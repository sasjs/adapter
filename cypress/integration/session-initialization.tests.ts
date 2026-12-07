describe('session initialization', () => {
  let appUrl: string

  beforeEach(() => {
    cy.env(['sasjsTestsUrl']).then(({ sasjsTestsUrl }) => {
      appUrl = sasjsTestsUrl
      cy.intercept('GET', '**/config.json', {
        sasJsConfig: {
          serverType: 'SASVIYA',
          serverUrl: new URL(appUrl).origin,
          appLoc: '/Public/app/adapter-tests',
          contextName: 'SAS Job Execution compute context'
        }
      })
    })
  })

  it('does not render login while an existing session is being checked', () => {
    let sessionStarted = false
    let sessionReleased = false
    let releaseSession!: () => void
    const sessionGate = new Promise<void>((resolve) => {
      releaseSession = resolve
    })
    cy.intercept('GET', '**/identities/users/@currentUser', (req) => {
      sessionStarted = true
      return sessionGate.then(() => {
        sessionReleased = true
        req.reply({
          statusCode: 200,
          body: { id: 'desktop-user', name: 'Desktop User' }
        })
      })
    }).as('session')
    cy.then(() => cy.visit(appUrl))
    cy.wrap(null).should(() => expect(sessionStarted).to.equal(true))
    cy.get('body').then(($body) => {
      expect(sessionReleased, 'session response still held').to.equal(false)
      expect($body.find('login-form').length).to.equal(0)
      releaseSession()
    })
    cy.wait('@session')
    cy.get('tests-view').should('exist')
    cy.get('login-form').should('not.exist')
  })

  it('keeps the login form when credentials are rejected', () => {
    cy.intercept('GET', '**/identities/users/@currentUser', {
      statusCode: 401,
      body: 'Unauthorized'
    }).as('session')
    cy.intercept('**/SASLogon/**', { statusCode: 200, body: '<html></html>' })
    cy.intercept('POST', '**/SASLogon/login', {
      statusCode: 200,
      body: 'Invalid credentials'
    }).as('login')
    cy.then(() => cy.visit(appUrl))
    cy.wait('@session')
    cy.get('login-form').shadow().find('#username').type('bad-user')
    cy.get('login-form').shadow().find('#password').type('bad-password')
    cy.get('login-form').shadow().find('#submit-btn').click()
    cy.wait('@login')
    cy.get('login-form').shadow().find('#error').should('not.be.empty')
    cy.get('tests-view').should('not.exist')
  })

  it('requires a successful login after an unauthenticated session check', () => {
    cy.intercept('GET', '**/identities/users/@currentUser', {
      statusCode: 401,
      body: 'Unauthorized'
    }).as('session')
    cy.intercept('**/SASLogon/**', { statusCode: 200, body: '<html></html>' })
    cy.intercept('POST', '**/SASLogon/login', (req) => {
      expect(req.body).to.include('username=test-user')
      expect(req.body).to.include('password=test-password')
      req.reply({ statusCode: 200, body: 'You have signed in.' })
    }).as('login')
    cy.then(() => cy.visit(appUrl))
    cy.wait('@session')
    cy.get('login-form', { timeout: 10000 }).should('exist')
    cy.get('tests-view').should('not.exist')
    cy.get('login-form').shadow().find('#username').type('test-user')
    cy.get('login-form').shadow().find('#password').type('test-password')
    cy.get('login-form').shadow().find('#submit-btn').click()
    cy.wait('@login')
    cy.get('tests-view').should('exist')
    cy.get('login-form').should('not.exist')
  })
})
