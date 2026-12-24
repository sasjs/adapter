// The browser has no cookie jar wrapper. attachCookieJar treats the missing
// wrapper function as "not supported" and skips jar setup.
module.exports = { wrapper: undefined }
