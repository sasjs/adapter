// Browser stand-in for the Node `form-data` package.
//
// Source only instantiates NodeFormData through the platform module in Node
// paths; `createFormData` returns the native FormData in a browser. The class
// stays a value so `instanceof NodeFormData` and `import NodeFormData` keep
// working without bundling the Node stream polyfill tree.
class NodeFormData {}

module.exports = NodeFormData
module.exports.default = NodeFormData
