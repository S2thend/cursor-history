import { createRequire } from 'node:module';

/** Read our package metadata from either the source/ESM or nested CommonJS layout. */
function readPackageVersion(): string {
  // .cts provides __filename in both builds, without requiring newer JSON import syntax.
  const requireFromModule = createRequire(__filename);
  for (const relativePath of ['../../package.json', '../../../package.json']) {
    let metadata: { name?: string; version?: string };
    try {
      metadata = requireFromModule(relativePath) as typeof metadata;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND') continue;
      throw error;
    }
    if (metadata.name === 'cursor-history') {
      if (typeof metadata.version !== 'string' || metadata.version.length === 0) {
        throw new Error('cursor-history package.json is missing its version.');
      }
      return metadata.version;
    }
  }
  throw new Error('Cannot locate cursor-history package.json relative to the version module.');
}

/** Installed package version, cached for the lifetime of this module. */
export const PACKAGE_VERSION = readPackageVersion();
