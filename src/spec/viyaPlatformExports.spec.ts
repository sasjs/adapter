import * as viyaPlatform from '../entries/viyaPlatform'

describe('Viya platform deep exports', () => {
  it('retains the existing deployment helpers as callable exports', () => {
    expect(typeof (viyaPlatform as any).deployViyaServicePack).toBe('function')
    expect(typeof (viyaPlatform as any).createViyaFoldersAndServices).toBe(
      'function'
    )
  })
})
