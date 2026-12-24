// The browser has no https module. createHttpsAgent is guarded by isNode()
// before it is called; constructing an agent here throws if that guard fails.
class Agent {
  constructor() {
    throw new Error('HTTPS agents are only available in Node.js.')
  }
}

module.exports = { Agent }
