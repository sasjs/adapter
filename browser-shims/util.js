// A tiny replacement for Node's util.inspect; host.inspectValue only calls it
// in Node, and the browser path uses JSON.stringify directly.
module.exports = {
  inspect(value) {
    return typeof value === 'string' ? value : JSON.stringify(value)
  }
}
