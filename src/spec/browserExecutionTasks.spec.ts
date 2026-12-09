import { executionTasksTests } from '../../sasjs-tests/src/testSuites/executionTasks'

describe('runAsTask browser assertions', () => {
  const metadata = {
    _PROGRAM: '/Public/app/adapter-tests/services/common/sendArr',
    SYSCC: '0'
  }

  // Keyed by the payload each suite title names, so the suite can be reordered
  // or extended without disturbing the expectations already here.
  const payloads: Record<
    string,
    { input: any; webout: Record<string, string[][]> }
  > = {
    'no inputs': { input: null, webout: {} },
    'one input table': {
      input: { table1: [{ col1: 'first col value' }] },
      webout: { table1: [['first col value']] }
    },
    'multiple input tables': {
      input: {
        table1: [{ col1: 'first col value' }],
        table2: [{ col2: 'second table value' }]
      },
      webout: {
        table1: [['first col value']],
        table2: [['second table value']]
      }
    },
    'semicolon payload, single table, blob path': {
      input: { table1: [{ col1: 'value with ; semicolon' }] },
      webout: { table1: [['value with ; semicolon']] }
    },
    'semicolon payload, multi-table, blob path': {
      input: {
        table1: [{ col1: 'value with ; semicolon' }],
        table2: [{ col2: 'another; value' }]
      },
      webout: {
        table1: [['value with ; semicolon']],
        table2: [['another; value']]
      }
    }
  }

  const findTest = (adapter: any, title: string) =>
    executionTasksTests(adapter).tests.find((test) => test.title === title)!

  // Every suite case must name a known payload and its runAsTask mode. A case
  // this spec has no expectation for fails here rather than going unchecked.
  const cases = executionTasksTests({} as any).tests.map(({ title }) => {
    const [, payloadName, mode] =
      title.match(/^(.*) \(runAsTask=(true|false)\)$/) || []
    const payload = payloads[payloadName]
    if (!payload) throw new Error(`No expected payload for case: ${title}`)

    return { title, runAsTask: mode === 'true', ...payload }
  })

  it.each(cases)(
    '$title sends the expected request and preserves success and failure',
    async ({ title, runAsTask, input, webout }) => {
      const response = { ...metadata, ...webout }
      const error = new Error('request failed')
      const request = jest
        .fn()
        .mockResolvedValueOnce(response)
        .mockRejectedValueOnce(error)
      const test = findTest({ request }, title)

      expect(await test.test({})).toEqual({ ok: true, res: response })
      expect(await test.test({})).toEqual({ ok: false, error })
      expect(request).toHaveBeenCalledTimes(2)
      expect(request).toHaveBeenCalledWith('services/common/sendArr', input, {
        useComputeApi: null,
        runAsTask
      })
    }
  )

  it.each(cases)(
    '$title accepts its expected webout and rejects HTTP errors or bad output',
    ({ title, webout }) => {
      const assertion = findTest({}, title).assertion!
      const expectsTables = Object.keys(webout).length > 0

      expect(assertion({ ok: true, res: { ...metadata, ...webout } })).toBe(
        true
      )
      expect(assertion({ ok: true, res: metadata })).toBe(!expectsTables)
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
      if (expectsTables) expect(assertion({ ok: true, res: {} })).toBe(false)
    }
  )
})
