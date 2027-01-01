import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface AppPaths {
  appRoot: string;
  releaseDir: string;
  sharedRoot: string;
  releasesRoot: string;
  pointerFile: string;
  viewsDir: string;
  publicDir: string;
  configDir: string;
  storageDir: string;
  logsDir: string;
  backupsDir: string;
  updatesDir: string;
  tempDir: string;
  tmpDir: string;
  cacheDir: string;
  migrationsDir: string;
  updateStateDir: string;
  rootLogDir: string;
  stderrLogFile: string;
  configFile: string;
  sqliteDbFile: string;
  updateLockFile: string;
  maintenanceFile: string;
  restartMarkerFile: string;
  installLockFile: string;
}

export function resolveDefaultAppRoot(): string {
  if (process.env.BH_APP_ROOT) {
    return path.resolve(process.env.BH_APP_ROOT);
  }
  // When running from dist/src/core, go up 3 levels; from src/core, go up 2 levels
  const parent2 = path.resolve(__dirname, '../..');
  if (path.basename(parent2) === 'dist') {
    return path.resolve(parent2, '..');
  }
  return parent2;
}

export function createAppPaths(overrides?: {
  appRoot?: string;
  releaseDir?: string;
  sharedRoot?: string;
  releasesRoot?: string;
  pointerFile?: string;
}): AppPaths {
  const appRoot = path.resolve(overrides?.appRoot ?? resolveDefaultAppRoot());
  const releaseDir = path.resolve(
    overrides?.releaseDir ?? process.env.BH_RELEASE_DIR ?? appRoot
  );
  const sharedRoot = path.resolve(
    overrides?.sharedRoot ??
      process.env.BH_SHARED_ROOT ??
      (fs.existsSync(path.join(appRoot, 'shared'))
        ? path.join(appRoot, 'shared')
        : path.join(appRoot, 'private'))
  );
  const releasesRoot = path.resolve(
    overrides?.releasesRoot ?? process.env.BH_RELEASES_ROOT ?? path.join(appRoot, 'releases')
  );
  const standardPointer = path.join(appRoot, 'current-release.json');
  const standalonePointer = path.join(sharedRoot, 'update-state', 'active-release.json');
  const defaultPointer = (() => {
    const hasStd = fs.existsSync(standardPointer);
    const hasAlt = fs.existsSync(standalonePointer);
    if (hasAlt && !hasStd) return standalonePointer;
    if (hasStd && hasAlt) {
      try {
        const stdRaw = JSON.parse(fs.readFileSync(standardPointer, 'utf8')) as { activatedAt?: string };
        const altRaw = JSON.parse(fs.readFileSync(standalonePointer, 'utf8')) as { activatedAt?: string };
        const stdTs = Date.parse(stdRaw?.activatedAt || '') || 0;
        const altTs = Date.parse(altRaw?.activatedAt || '') || 0;
        if (altTs > stdTs) return standalonePointer;
      } catch {
        // Fall through to standard pointer
      }
    }
    return standardPointer;
  })();
  const pointerFile = path.resolve(
    overrides?.pointerFile ?? process.env.BH_POINTER_FILE ?? defaultPointer
  );

  // Locate views & public inside active releaseDir (or root fallback)
  const viewsDir = fs.existsSync(path.join(releaseDir, 'views'))
    ? path.join(releaseDir, 'views')
    : fs.existsSync(path.join(releaseDir, 'dist', 'views'))
      ? path.join(releaseDir, 'dist', 'views')
      : path.join(appRoot, 'views');

  const publicDir = fs.existsSync(path.join(releaseDir, 'public'))
    ? path.join(releaseDir, 'public')
    : fs.existsSync(path.join(releaseDir, 'dist', 'public'))
      ? path.join(releaseDir, 'dist', 'public')
      : path.join(appRoot, 'public');

  const configDir = path.join(sharedRoot, 'config');
  const storageDir = path.join(sharedRoot, 'storage');
  const logsDir = path.join(sharedRoot, 'logs');
  const backupsDir = path.join(sharedRoot, 'backups');
  const updatesDir = path.join(sharedRoot, 'updates');
  const tempDir = path.join(sharedRoot, 'temporary');
  const tmpDir = path.join(sharedRoot, 'tmp');
  const cacheDir = path.join(sharedRoot, 'cache');
  const migrationsDir = path.join(sharedRoot, 'migrations');
  const updateStateDir = path.join(sharedRoot, 'update-state');
  const rootLogDir = path.join(appRoot, 'log');
  const stderrLogFile = path.join(rootLogDir, 'stderr.log');

  return {
    appRoot,
    releaseDir,
    sharedRoot,
    releasesRoot,
    pointerFile,
    viewsDir,
    publicDir,
    configDir,
    storageDir,
    logsDir,
    backupsDir,
    updatesDir,
    tempDir,
    tmpDir,
    cacheDir,
    migrationsDir,
    updateStateDir,
    rootLogDir,
    stderrLogFile,
    configFile: path.join(configDir, 'app.json'),
    sqliteDbFile: path.join(storageDir, 'baskethunt.sqlite'),
    updateLockFile: path.join(updateStateDir, 'update.lock'),
    maintenanceFile: path.join(updateStateDir, 'maintenance.json'),
    restartMarkerFile: path.join(updateStateDir, 'restart.request'),
    installLockFile: path.join(configDir, 'install.lock'),
  };
}

export function ensurePrivateDirectories(paths: AppPaths): void {
  const dirs = [
    paths.sharedRoot,
    paths.releasesRoot,
    paths.configDir,
    paths.storageDir,
    paths.logsDir,
    paths.backupsDir,
    paths.updatesDir,
    paths.tempDir,
    paths.tmpDir,
    paths.cacheDir,
    paths.migrationsDir,
    paths.updateStateDir,
    paths.rootLogDir,
  ];
  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  }
  // Ensure log/stderr.log exists without ever truncating existing logs
  try {
    if (!fs.existsSync(paths.stderrLogFile)) {
      const fd = fs.openSync(paths.stderrLogFile, 'a', 0o640);
      fs.closeSync(fd);
    }
  } catch {
    // Non-fatal if hosting restricts root-level log file creation
  }
}
