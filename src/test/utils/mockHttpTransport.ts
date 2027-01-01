export const createMockHttpTransport = () => ({
  defaults: { headers: {} as Record<string, string | number> },
  interceptors: {
    request: { use: jest.fn(), eject: jest.fn() },
    response: { use: jest.fn(), eject: jest.fn() }
  },
  request: jest.fn(),
  get: jest.fn(),
  post: jest.fn(),
  put: jest.fn(),
  delete: jest.fn(),
  patch: jest.fn(),
  setMockReadiness: jest.fn()
})
