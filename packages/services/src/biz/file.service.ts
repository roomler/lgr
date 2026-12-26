import { File as FileModel, type IFile } from 'db/models'
import { createHash } from 'node:crypto'
import { config } from 'config'
import { mkdir } from 'fs/promises'
import { logger } from '../logger/logger.js'
import { toStored } from './files/stored-path.js'
import { containedJoin, safeFileName, stampedUploadPath } from './files/safe-path.js'

export async function uploadFile(
  orgId: string,
  userId: string,
  module: string,
  file: { name: string; type: string; size: number; arrayBuffer: () => Promise<ArrayBuffer> },
): Promise<IFile> {
  const now = new Date()
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  // ⚠ `module` and `file.name` are both the caller's: neither may carry a path.
  const dir = containedJoin(config.upload.dir, orgId, safeFileName(module), String(year), month)

  await mkdir(dir, { recursive: true })

  const filePath = stampedUploadPath(dir, file.name)
  const buffer = await file.arrayBuffer()
  await Bun.write(filePath, buffer)

  const doc = await FileModel.create({
    orgId,
    uploadedBy: userId,
    originalName: file.name,
    storagePath: toStored(filePath), // FR-20.24: relative to the upload root
    storageProvider: 'local',
    mimeType: file.type,
    size: file.size,
    sha256: createHash('sha256').update(Buffer.from(buffer)).digest('hex'),
    module,
  })

  logger.info({ fileId: doc._id, name: file.name, module }, 'File uploaded')
  return doc
}
