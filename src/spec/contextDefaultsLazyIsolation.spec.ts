test('default lookup is synchronous without loading ContextManager, and initialization remains lazy', async () => {
  let loads = 0
  jest.doMock('../ContextManager', () => {
    loads++
    return jest.requireActual('../ContextManager')
  })
  try {
    await jest.isolateModulesAsync(async () => {
      const { SASViyaApiClient } = require('../SASViyaApiClient')
      const { RequestClient } = require('../request/RequestClient')
      const client = new SASViyaApiClient(
        'http://127.0.0.1',
        '',
        '',
        new RequestClient('http://127.0.0.1')
      )
      const defaults = client.getDefaultComputeContexts()
      expect(Array.isArray(defaults)).toBe(true)
      expect(loads).toBe(0)
      const [first, second] = await Promise.all([
        client.getContextManager(),
        client.getContextManager()
      ])
      expect(loads).toBe(1)
      expect(first).toBe(second)
      expect(first.getDefaultComputeContexts).toBe(defaults)
    })
  } finally {
    jest.dontMock('../ContextManager')
  }
})
