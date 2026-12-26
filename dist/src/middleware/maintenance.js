import fs from 'node:fs';
import { atomicWriteJson, readJsonIfExists } from '../utilities/fs-safe.js';
export class MaintenanceMode {
    paths;
    constructor(paths) {
        this.paths = paths;
    }
    getState() {
        const state = readJsonIfExists(this.paths.maintenanceFile);
        return state?.active ? state : null;
    }
    isActive() {
        return this.getState() !== null;
    }
    enable(reason, jobId) {
        atomicWriteJson(this.paths.maintenanceFile, {
            active: true,
            reason,
            jobId,
            startedAt: new Date().toISOString(),
        }, 0o640);
    }
    disable() {
        try {
            if (fs.existsSync(this.paths.maintenanceFile)) {
                fs.unlinkSync(this.paths.maintenanceFile);
            }
        }
        catch {
            // Non-fatal
        }
    }
}
