// Browser stand-in for tough-cookie. Cookie jar methods are no-ops; the
// platform's attachCookieJar returns false in a browser so a jar is not used.
class CookieJar {
  removeAllCookiesSync() {}
  removeAllCookies() {
    return Promise.resolve()
  }
}

module.exports = { CookieJar }
