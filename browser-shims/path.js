// joinPath is only reached by Node file-stream paths. The browser platform
// throws before it gets here; this keeps the fallback harmless.
module.exports = {
  join(...parts) {
    return parts.filter((part) => part !== '').join('/')
  }
}
