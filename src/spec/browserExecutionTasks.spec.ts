import { executionTasksTests } from '../../sasjs-tests/src/testSuites/executionTasks'

describe('runAsTask browser assertions', () => {
  const suite = executionTasksTests({} as any)
  const metadata = {
    _PROGRAM: '/Public/app/adapter-tests/services/common/sendArr',
    SYSCC: '0'
  }
  const valid = [
    {},
    {},
    { table1: [['first col value']] },
    { table1: [['first col value']] },
    { table1: [['first col value']], table2: [['second table value']] },
    { table1: [['first col value']], table2: [['second table value']] },
    { table1: [['value with ; semicolon']] },
    { table1: [['value with ; semicolon']] },
    { table1: [['value with ; semicolon']], table2: [['another; value']] },
    { table1: [['value with ; semicolon']], table2: [['another; value']] }
  ]

  const inputData = [
    null,
    null,
    { table1: [{ col1: 'first col value' }] },
    { table1: [{ col1: 'first col value' }] },
    {
      table1: [{ col1: 'first col value' }],
      table2: [{ col2: 'second table value' }]
    },
    {
      table1: [{ col1: 'first col value' }],
      table2: [{ col2: 'second table value' }]
    },
    { table1: [{ col1: 'value with ; semicolon' }] },
    { table1: [{ col1: 'value with ; semicolon' }] },
    {
      table1: [{ col1: 'value with ; semicolon' }],
      table2: [{ col2: 'another; value' }]
    },
    {
      table1: [{ col1: 'value with ; semicolon' }],
      table2: [{ col2: 'another; value' }]
    }
  ]

  it.each(suite.tests.map((test, index) => [test.title, index] as const))(
    '%s sends the expected request and preserves success and failure',
    async (_title, index) => {
      const response = { ...metadata, ...valid[index] }
      const error = new Error('request failed')
      const request = jest
        .fn()
        .mockResolvedValueOnce(response)
        .mockRejectedValueOnce(error)
      const test = executionTasksTests({ request } as any).tests[index]

      expect(await test.test({})).toEqual({ ok: true, res: response })
      expect(await test.test({})).toEqual({ ok: false, error })
      expect(request).toHaveBeenCalledTimes(2)
      expect(request).toHaveBeenCalledWith(
        'services/common/sendArr',
        inputData[index],
        {
          useComputeApi: null,
          runAsTask: index % 2 === 1
        }
      )
    }
  )

  it.each(suite.tests.map((test, index) => [test.title, index] as const))(
    '%s accepts its expected webout and rejects HTTP errors or bad output',
    (_title, index) => {
      const assertion = suite.tests[index].assertion!
      expect(
        assertion({ ok: true, res: { ...metadata, ...valid[index] } })
      ).toBe(true)
      expect(assertion({ ok: true, res: metadata })).toBe(index < 2)
      expect(assertion({ ok: true, res: { ...metadata, SYSCC: '8' } })).toBe(
        false
      )
      expect(
        assertion({ ok: true, res: { ...metadata, _PROGRAM: '/other' } })
      ).toBe(false)
      expect(
        assertion({ ok: true, res: 'Unsupported Viya web-job request.' })
      ).toBe(false)
      expect(
        assertion({ ok: true, res: { error: { message: 'failed' } } })
      ).toBe(false)
      expect(assertion({ ok: false, error: 'failed' })).toBe(false)
      if (index >= 2) expect(assertion({ ok: true, res: {} })).toBe(false)
    }
  )
})
