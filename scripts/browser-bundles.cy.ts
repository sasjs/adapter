// Loaded by scripts/browser-bundle-check.mjs after a real webpack build.
// The fixture is a script tag with a restrictive CSP, not an ESM import.
for (const variant of ['full', 'sas9']) {
  describe(`${variant} script-tag bundle`, () => {
    it('loads and makes a multipart SAS 9 service request', () => {
      cy.env(['bundleCheckUrl']).then(({ bundleCheckUrl }) => {
        cy.intercept('POST', '**/SASStoredProcess/do/**').as('job')
        cy.visit(`${bundleCheckUrl}/${variant}`)
        cy.window().then(async (win: any) => {
          expect(win.SASjs, 'UMD namespace').to.be.an('object')
          expect(win.SASjs.default, 'default constructor').to.be.a('function')
          const adapter = new win.SASjs.default({
            serverType: 'SAS9',
            serverUrl: bundleCheckUrl,
            appLoc: '/Public/example',
            debug: false
          })
          expect(adapter.getSasjsConfig().serverType).to.equal('SAS9')
          const response = await adapter.request('service', {
            input: [{ NAME: 'browser-value' }]
          })
          expect(response).to.deep.equal({ example: [{ VALUE: 42 }] })
        })
        cy.wait('@job').then(({ request, response }) => {
          expect(request.method).to.equal('POST')
          expect(request.url).to.include('_program=/Public/example/service')
          expect(request.headers['content-type']).to.match(
            /^multipart\/form-data; boundary=/
          )
          expect(response?.statusCode).to.equal(200)
          expect(response?.body).to.deep.equal({ example: [{ VALUE: 42 }] })
        })
      })
    })

    it('rejects a failed service response', () => {
      cy.env(['bundleCheckUrl']).then(({ bundleCheckUrl }) => {
        cy.intercept('POST', '**/SASStoredProcess/do/**').as('refusal')
        cy.visit(`${bundleCheckUrl}/${variant}`)
        cy.window().then(async (win: any) => {
          const adapter = new win.SASjs.default({
            serverType: 'SAS9',
            serverUrl: bundleCheckUrl,
            appLoc: '/Public/example',
            debug: false
          })
          let rejected = false
          try {
            await adapter.request('reject', {
              input: [{ NAME: 'browser-value' }]
            })
          } catch {
            rejected = true
          }
          expect(rejected, 'HTTP 500 rejects the request').to.equal(true)
        })
        cy.wait('@refusal').its('response.statusCode').should('equal', 500)
      })
    })
  })
}

for (const [serverType, route] of [
  ['SASVIYA', 'SASJobExecution'],
  ['SASJS', 'SASjsApi/stp/execute']
]) {
  it(`full script-tag bundle handles ${serverType} requests`, () => {
    cy.env(['bundleCheckUrl']).then(({ bundleCheckUrl }) => {
      cy.intercept('POST', `**/${route}/**`).as('job')
      cy.visit(`${bundleCheckUrl}/full`)
      cy.window().then(async (win: any) => {
        const adapter = new win.SASjs.default({
          serverType,
          serverUrl: bundleCheckUrl,
          appLoc: '/Public/example',
          debug: false,
          useComputeApi: null
        })
        const response = await adapter.request('service', {
          input: [{ NAME: 'browser-value' }]
        })
        expect(response).to.deep.equal({ example: [{ VALUE: 42 }] })
      })
      cy.wait('@job').then(({ request, response }) => {
        expect(request.url).to.include('_program=/Public/example/service')
        expect(request.headers['content-type']).to.match(
          /^multipart\/form-data; boundary=/
        )
        expect(response?.statusCode).to.equal(200)
        expect(response?.body).to.deep.equal({ example: [{ VALUE: 42 }] })
      })
    })
  })
}
