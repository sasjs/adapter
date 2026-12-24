import { generateTimestamp } from '@sasjs/utils/time'
import { getCwd } from '../../utils/host'
import { createWriteStream, isFolder, joinPath } from '../../platform'
import { Job } from '../../types'

export const getFileStream = async (job: Job, filePath?: string) => {
  const logPath = filePath || getCwd()
  const isFolderPath = await isFolder(logPath)
  if (isFolderPath) {
    const logFileName = `${job.name || 'job'}-${generateTimestamp()}.log`
    const logFilePath = joinPath(filePath || getCwd(), logFileName)
    return await createWriteStream(logFilePath)
  } else {
    return await createWriteStream(logPath)
  }
}
