import fsp from 'fs/promises';

/**
 * Async replacement for fs.existsSync, for anything on a request path.
 *
 * STAB-FIX: fs.existsSync/readdirSync/statSync block the event loop on every call.
 * On a healthy local disk that is invisible, but `data/` also lives on network
 * shares here - one slow stat then stalls EVERY other in-flight request, including
 * /api/health, which a process manager watches. (data-loader.service.ts documents
 * the same rule for readdir; this is the shared copy of it.)
 *
 * This used to be two private helpers with the same name - one in
 * data-loader.service.ts and one in trend.service.ts - that had already drifted
 * apart (only one of them guarded an empty path). Call sites: data-loader,
 * trend, and sync (whose two fs.existsSync(snapshotPath) checks were the last
 * blocking stats left on a request path).
 */
export async function existsAsync(target: string): Promise<boolean> {
  if (!target) return false;
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}
