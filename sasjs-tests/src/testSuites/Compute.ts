/* eslint-disable @typescript-eslint/no-explicit-any */
import type SASjs from '@sasjs/adapter'
import type { TestSuite } from '../types'

const stringData: any = { table1: [{ col1: 'first col value' }] }

export const computeTests = (adapter: SASjs, appLoc: string): TestSuite => ({
  name: 'Compute',
  tests: [
    {
      title: 'Compute API request',
      description: 'Should run the request with compute API approach',
      test: async () => {
        return await adapter.request('services/common/sendArr', stringData)
      },
      assertion: (response: any) => {
        return response.table1[0][0] === stringData.table1[0].col1
      }
    },
    {
      title: 'JES API request',
      description: 'Should run the request with JES API approach',
      test: async () => {
        const config = {
          useComputeApi: false
        }

        return await adapter.request(
          'services/common/sendArr',
          stringData,
          config
        )
      },
      assertion: (response: any) => {
        return response.table1[0][0] === stringData.table1[0].col1
      }
    },
    {
      title: 'Start Compute Job - not waiting for result',
      description: 'Should start a compute job and return the session',
      test: () => {
        const data: any = { table1: [{ col1: 'first col value' }] }
        return adapter.startComputeJob(
          `${appLoc}/services/common/sendArr`,
          data
        )
      },
      assertion: (res: any) => {
        const expectedProperties = ['id', 'applicationName', 'attributes']
        return validate(expectedProperties, res)
      }
    },
    {
      title: 'Start Compute Job - waiting for result',
      description: 'Should start a compute job and return the job',
      test: () => {
        const data: any = { table1: [{ col1: 'first col value' }] }
        return adapter.startComputeJob(
          `${appLoc}/services/common/sendArr`,
          data,
          {},
          undefined,
          true
        )
      },
      assertion: (res: any) => {
        const expectedProperties = [
          'id',
          'state',
          'creationTimeStamp',
          'jobConditionCode'
        ]
        return validate(expectedProperties, res.job)
      }
    },
    {
      title: 'Execute Script Viya - complete job',
      description: 'Should execute sas file and return log',
      test: () => {
        const fileLines = [
          ` /* SASJS_MOCK: /Public/app/adapter-tests/services/mock/execCompleted */`,
          `data;`,
          `do x=1 to 100;`,
          `output;`,
          `end;`,
          `run;`
        ]

        return adapter.executeScript({
          fileName: 'sasCode.sas',
          linesOfCode: fileLines,
          contextName: 'SAS Studio compute context',
          debug: true
        })
      },
      assertion: (res: any) => {
        // Match actual source lines, not the comment, without pinning line numbers.
        return (
          res?.job?.state === 'completed' &&
          /(?:^|\n)[ \t]*\d+[ \t]+data;\r?\n[ \t]*\d+[ \t]+do x=1 to 100;\r?\n[ \t]*\d+[ \t]+output;\r?\n[ \t]*\d+[ \t]+end;\r?\n[ \t]*\d+[ \t]+run;(?:\r?\n|$)/.test(
            res.log
          )
        )
      }
    },
    {
      title: 'Execute Script Viya - failed job',
      description: 'Should execute sas file and return log',
      test: () => {
        const fileLines = [
          ' /* SASJS_MOCK: /Public/app/adapter-tests/services/mock/execFailed */',
          `%abort;`
        ]

        return adapter
          .executeScript({
            fileName: 'sasCode.sas',
            linesOfCode: fileLines,
            contextName: 'SAS Studio compute context',
            debug: true
          })
          .then(
            () => null,
            (error: any) => error
          )
      },
      assertion: (res: any) => {
        return (
          res?.name === 'ComputeJobExecutionError' &&
          // Viya reports a failed compute job as error; the emulated estate uses failed.
          (res?.job?.state === 'failed' || res?.job?.state === 'error') &&
          /(?:^|\n)[ \t]*\d+[ \t]+%abort;\r?\nERROR: The %ABORT statement is not valid in open code\.(?:\r?\n|$)/.test(
            res.log
          )
        )
      }
    }
  ]
})

const validate = (expectedProperties: string[], data: any): boolean => {
  const actualProperties = Object.keys(data)

  const isValid = expectedProperties.every((property) =>
    actualProperties.includes(property)
  )
  return isValid
}
