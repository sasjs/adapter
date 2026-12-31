/* eslint-disable prefer-const */
/* eslint-disable @typescript-eslint/no-explicit-any */
import type SASjs from '@sasjs/adapter'
import type { TestSuite } from '../types'

export const fileUploadTests = (adapter: SASjs): TestSuite => ({
  name: 'File Upload Tests',
  tests: [
    {
      title: 'Upload File',
      description: 'Should upload the file to VIYA',
      test: async () => {
        let blob: any = new Blob(['test'], { type: 'text/html' })
        blob['lastModifiedDate'] = ''
        blob['name'] = 'macvars_testfile'
        let file = blob

        const filesToUpload = [
          {
            file: file,
            fileName: file.name
          }
        ]

        return adapter.uploadFile(
          'services/common/sendMacVars',
          filesToUpload,
          null
        )
      },
      assertion: (response: any) =>
        (response.macvars as any[]).findIndex(
          (el: any) => el.NAME === '_WEBIN_FILE_COUNT' && el.VALUE === '1'
        ) > -1 &&
        (response.macvars as any[]).findIndex(
          (el: any) =>
            el.NAME === '_WEBIN_FILENAME' &&
            typeof el.VALUE === 'string' &&
            // SASjs Server can return this static filename with macro-quote markers.
            el.VALUE.replace(/^\x01([^\x01\x02]*)\x02$/, '$1') ===
              'macvars_testfile'
        ) > -1
    }
  ]
})
