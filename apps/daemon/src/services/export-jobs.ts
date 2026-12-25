/**
 * Additive export-job persistence for the mobile v1 API.
 *
 * Jobs survive daemon restarts (unlike the in-memory generation-job store).
 * Completed artifacts expire 24h after completion; the download route
 * enforces expiry and the row is cleaned up lazily.
 */
export function migrateExportJobs(db: any): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS export_jobs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      format TEXT NOT NULL CHECK (format IN ('pdf', 'zip')),
      file_name TEXT,
      status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
      file_path TEXT,
      filename TEXT,
      mime TEXT,
      size_bytes INTEGER,
      error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_export_jobs_project
      ON export_jobs(project_id, created_at DESC);
  `);
}

export interface ExportJobRow {
  id: string;
  projectId: string;
  format: 'pdf' | 'zip';
  fileName: string | null;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  filePath: string | null;
  filename: string | null;
  mime: string | null;
  sizeBytes: number | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
}

function rowToJob(row: any): ExportJobRow {
  return {
    id: row.id,
    projectId: row.project_id,
    format: row.format,
    fileName: row.file_name ?? null,
    status: row.status,
    filePath: row.file_path ?? null,
    filename: row.filename ?? null,
    mime: row.mime ?? null,
    sizeBytes: row.size_bytes == null ? null : Number(row.size_bytes),
    error: row.error ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    expiresAt: row.expires_at == null ? null : Number(row.expires_at),
  };
}

export function createExportJob(
  db: any,
  input: { id: string; projectId: string; format: 'pdf' | 'zip'; fileName?: string | null; now?: number },
): ExportJobRow {
  const now = input.now ?? Date.now();
  db.prepare(`INSERT INTO export_jobs
    (id, project_id, format, file_name, status, file_path, filename, mime, size_bytes, error, created_at, updated_at, expires_at)
    VALUES (?, ?, ?, ?, 'queued', NULL, NULL, NULL, NULL, NULL, ?, ?, NULL)`)
    .run(input.id, input.projectId, input.format, input.fileName ?? null, now, now);
  return getExportJob(db, input.id)!;
}

export function getExportJob(db: any, id: string): ExportJobRow | null {
  const row = db.prepare('SELECT * FROM export_jobs WHERE id = ?').get(id);
  return row ? rowToJob(row) : null;
}

export function updateExportJob(
  db: any,
  id: string,
  patch: Partial<Pick<ExportJobRow, 'status' | 'filePath' | 'filename' | 'mime' | 'sizeBytes' | 'error' | 'expiresAt'>>,
  now = Date.now(),
): ExportJobRow | null {
  const current = getExportJob(db, id);
  if (!current) return null;
  const next = { ...current, ...patch, updatedAt: now };
  db.prepare(`UPDATE export_jobs SET status = ?, file_path = ?, filename = ?, mime = ?,
    size_bytes = ?, error = ?, updated_at = ?, expires_at = ? WHERE id = ?`)
    .run(next.status, next.filePath, next.filename, next.mime, next.sizeBytes, next.error, next.updatedAt, next.expiresAt, id);
  return next;
}

export function deleteExportJob(db: any, id: string): boolean {
  return db.prepare('DELETE FROM export_jobs WHERE id = ?').run(id).changes === 1;
}