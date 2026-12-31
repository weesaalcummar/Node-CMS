import crypto from 'node:crypto';
import fs from 'node:fs';
const MAGIC_V1 = Buffer.from('BHE1', 'ascii');
const MAGIC_V2 = Buffer.from('BHE2', 'ascii');
export const DEFAULT_CHUNK_SIZE = 64 * 1024; // 64 KiB
/**
 * Derives a unique 12-byte GCM IV per chunk by XORing the big-endian chunk index
 * into the last 4 bytes of the random base nonce. Never reuses a nonce/key pair.
 */
function deriveChunkIv(baseNonce, chunkIndex) {
    const iv = Buffer.from(baseNonce);
    const idx = chunkIndex >>> 0;
    iv[8] = (iv[8] ^ ((idx >>> 24) & 0xff)) & 0xff;
    iv[9] = (iv[9] ^ ((idx >>> 16) & 0xff)) & 0xff;
    iv[10] = (iv[10] ^ ((idx >>> 8) & 0xff)) & 0xff;
    iv[11] = (iv[11] ^ (idx & 0xff)) & 0xff;
    return iv;
}
/**
 * Streaming AES-256-GCM encryptor using authenticated chunk framing (BHE2).
 *
 * Frame layout:
 *   Header:  [MAGIC "BHE2":4][chunkSize:4 BE][baseNonce:12]
 *   Chunk i: [plainLen:4 BE (>0)][authTag:16][ciphertext:plainLen]
 *   EOF:     [0x00000000:4][eofTag:16]  (authenticates total chunk count -> detects truncation!)
 *
 * Memory usage is O(chunkSize) regardless of archive size.
 */
export async function encryptFileStreaming(srcPath, destPath, key, chunkSize = DEFAULT_CHUNK_SIZE) {
    const baseNonce = crypto.randomBytes(12);
    const header = Buffer.alloc(20);
    MAGIC_V2.copy(header, 0);
    header.writeUInt32BE(chunkSize, 4);
    baseNonce.copy(header, 8);
    const hash = crypto.createHash('sha256');
    const fdOut = fs.openSync(destPath, 'w', 0o600);
    let encryptedBytes = 0;
    let plaintextBytes = 0;
    let chunkIndex = 0;
    const writeAll = (buf) => {
        fs.writeSync(fdOut, buf);
        hash.update(buf);
        encryptedBytes += buf.length;
    };
    try {
        writeAll(header);
        const fdIn = fs.openSync(srcPath, 'r');
        try {
            const readBuf = Buffer.allocUnsafe(chunkSize);
            while (true) {
                const bytesRead = fs.readSync(fdIn, readBuf, 0, chunkSize, null);
                if (bytesRead === 0)
                    break;
                const plainChunk = readBuf.subarray(0, bytesRead);
                const iv = deriveChunkIv(baseNonce, chunkIndex);
                const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
                cipher.setAAD(Buffer.from(`chunk:${chunkIndex}`, 'ascii'));
                const enc = cipher.update(plainChunk);
                const final = cipher.final();
                const tag = cipher.getAuthTag();
                const lenBuf = Buffer.allocUnsafe(4);
                lenBuf.writeUInt32BE(bytesRead, 0);
                writeAll(lenBuf);
                writeAll(tag);
                if (enc.length > 0)
                    writeAll(enc);
                if (final.length > 0)
                    writeAll(final);
                plaintextBytes += bytesRead;
                chunkIndex++;
            }
        }
        finally {
            fs.closeSync(fdIn);
        }
        // Authenticated EOF sentinel binding chunk count so any trailing truncation fails GCM auth
        const eofIv = deriveChunkIv(baseNonce, chunkIndex);
        const eofCipher = crypto.createCipheriv('aes-256-gcm', key, eofIv);
        eofCipher.setAAD(Buffer.from(`eof:${chunkIndex}`, 'ascii'));
        eofCipher.final();
        const eofTag = eofCipher.getAuthTag();
        const zeroLen = Buffer.alloc(4, 0);
        writeAll(zeroLen);
        writeAll(eofTag);
        return { plaintextBytes, encryptedBytes, sha256: hash.digest('hex'), chunks: chunkIndex };
    }
    catch (err) {
        fs.closeSync(fdOut);
        try {
            fs.unlinkSync(destPath);
        }
        catch { }
        throw err;
    }
    finally {
        try {
            fs.closeSync(fdOut);
        }
        catch { }
    }
}
/**
 * Streaming decryptor supporting both BHE2 chunked AES-256-GCM and legacy BHE1 single-shot archives.
 * Fails hard on wrong key, missing key, corrupted byte, or truncated stream.
 */
export async function decryptFileStreaming(srcPath, destPath, key) {
    const fdIn = fs.openSync(srcPath, 'r');
    const magicBuf = Buffer.allocUnsafe(4);
    try {
        const mr = fs.readSync(fdIn, magicBuf, 0, 4, 0);
        if (mr !== 4) {
            throw new Error('Invalid or truncated encrypted backup header.');
        }
        const magic = magicBuf.toString('ascii');
        if (magic === 'BHE1') {
            fs.closeSync(fdIn);
            const raw = fs.readFileSync(srcPath);
            const plain = decryptBhe1Buffer(raw, key);
            fs.writeFileSync(destPath, plain, { mode: 0o600 });
            return { plaintextBytes: plain.length, format: 'BHE1' };
        }
        if (magic !== 'BHE2') {
            throw new Error(`Unsupported encrypted backup format header: "${magic}".`);
        }
        const headerRest = Buffer.allocUnsafe(16);
        if (fs.readSync(fdIn, headerRest, 0, 16, 4) !== 16) {
            throw new Error('Truncated BHE2 encrypted backup header.');
        }
        const baseNonce = headerRest.subarray(4, 16);
        const fdOut = fs.openSync(destPath, 'w', 0o600);
        let offset = 20;
        let chunkIndex = 0;
        let plaintextBytes = 0;
        let sawEof = false;
        const readExact = (len) => {
            const buf = Buffer.allocUnsafe(len);
            let got = 0;
            while (got < len) {
                const n = fs.readSync(fdIn, buf, got, len - got, offset + got);
                if (n === 0)
                    throw new Error('Truncated encrypted backup stream (unexpected EOF).');
                got += n;
            }
            offset += len;
            return buf;
        };
        try {
            while (true) {
                const lenBuf = readExact(4);
                const plainLen = lenBuf.readUInt32BE(0);
                const tag = readExact(16);
                if (plainLen === 0) {
                    const eofIv = deriveChunkIv(baseNonce, chunkIndex);
                    const eofDecipher = crypto.createDecipheriv('aes-256-gcm', key, eofIv);
                    eofDecipher.setAAD(Buffer.from(`eof:${chunkIndex}`, 'ascii'));
                    eofDecipher.setAuthTag(tag);
                    eofDecipher.final();
                    sawEof = true;
                    break;
                }
                if (plainLen > 16 * 1024 * 1024) {
                    throw new Error(`Encrypted backup chunk length out of bounds: ${plainLen}`);
                }
                const ct = readExact(plainLen);
                const iv = deriveChunkIv(baseNonce, chunkIndex);
                const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
                decipher.setAAD(Buffer.from(`chunk:${chunkIndex}`, 'ascii'));
                decipher.setAuthTag(tag);
                const dec = decipher.update(ct);
                const fin = decipher.final();
                if (dec.length > 0)
                    fs.writeSync(fdOut, dec);
                if (fin.length > 0)
                    fs.writeSync(fdOut, fin);
                plaintextBytes += plainLen;
                chunkIndex++;
            }
            if (!sawEof) {
                throw new Error('Encrypted backup stream missing authenticated EOF marker.');
            }
            return { plaintextBytes, format: 'BHE2' };
        }
        catch (err) {
            try {
                fs.unlinkSync(destPath);
            }
            catch { }
            throw err;
        }
        finally {
            try {
                fs.closeSync(fdOut);
            }
            catch { }
        }
    }
    finally {
        try {
            fs.closeSync(fdIn);
        }
        catch { }
    }
}
export function encryptBhe1Buffer(plain, key) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([MAGIC_V1, iv, tag, enc]);
}
export function decryptBhe1Buffer(payload, key) {
    if (payload.length < 32 || payload.subarray(0, 4).toString('ascii') !== 'BHE1') {
        throw new Error('Invalid encrypted backup payload header.');
    }
    const iv = payload.subarray(4, 16);
    const tag = payload.subarray(16, 32);
    const ciphertext = payload.subarray(32);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}
export function sha256Stream(stream) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        let bytes = 0;
        stream.on('data', (chunk) => {
            hash.update(chunk);
            bytes += chunk.length;
        });
        stream.on('error', reject);
        stream.on('end', () => resolve({ sha256: hash.digest('hex'), bytes }));
    });
}
export function streamToFileWithSha256(stream, destPath, mode = 0o600) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        let bytes = 0;
        const out = fs.createWriteStream(destPath, { mode });
        stream.on('data', (chunk) => {
            hash.update(chunk);
            bytes += chunk.length;
        });
        stream.on('error', (err) => {
            out.destroy();
            try {
                fs.unlinkSync(destPath);
            }
            catch { }
            reject(err);
        });
        out.on('error', (err) => {
            try {
                fs.unlinkSync(destPath);
            }
            catch { }
            reject(err);
        });
        out.on('finish', () => resolve({ sha256: hash.digest('hex'), bytes }));
        stream.pipe(out);
    });
}
