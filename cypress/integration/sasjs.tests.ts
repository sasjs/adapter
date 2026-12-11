context('sasjs-tests', function () {
  beforeEach(() => {
    cy.env(['sasjsTestsUrl']).then(({ sasjsTestsUrl }) => {
      cy.visit(sasjsTestsUrl)
    })
  })

  function waitForTestsToFinish(timeout: number) {
    const deadline = Date.now() + timeout
    function check() {
      cy.get('tests-view', { log: false }).then(($view) => {
        const shadow = ($view[0] as HTMLElement).shadowRoot
        const stillRunning = !!shadow?.querySelector('#run-btn:disabled')
        if (!stillRunning) return
        if (Date.now() >= deadline) {
          cy.log('Timed out waiting for tests to finish; reporting status')
          return
        }
        cy.wait(2000, { log: false })
        check()
      })
    }
    check()
  }

  function assertNoFailedTests() {
    cy.get('test-card').then(($cards) => {
      const failed: string[] = []
      const stuck: string[] = []
      const pending: string[] = []
      $cards.each((_, card) => {
        const shadow = (card as HTMLElement).shadowRoot
        if (!shadow) return
        const icon = shadow.querySelector('.status-icon')
        const title =
          shadow.querySelector('.header h3')?.textContent?.trim() ?? '(unknown)'
        if (icon?.classList.contains('failed')) {
          const error =
            shadow.querySelector('.error pre')?.textContent?.trim() ?? ''
          failed.push(error ? `- ${title}\n    ${error}` : `- ${title}`)
        } else if (icon?.classList.contains('running')) {
          stuck.push(`- ${title}`)
        } else if (icon?.classList.contains('pending')) {
          pending.push(`- ${title}`)
        }
      })
      const parts: string[] = []
      if (failed.length)
        parts.push(`${failed.length} failed:\n${failed.join('\n')}`)
      if (stuck.length)
        parts.push(`${stuck.length} stuck (running):\n${stuck.join('\n')}`)
      if (pending.length)
        parts.push(
          `${pending.length} did not start (pending):\n${pending.join('\n')}`
        )
      expect(parts, parts.join('\n\n')).to.be.empty
    })
  }

  function loginIfNeeded() {
    cy.get('login-form, tests-view', { timeout: 30000 }).should('exist')

    cy.get('body').then(($body) => {
      if ($body.find('login-form').length > 0) {
        cy.env(['username', 'password']).then(({ username, password }) => {
          expect(Boolean(username && password), 'login credentials configured')
            .to.be.true
          cy.get('login-form')
            .shadow()
            .find('#username')
            .should('be.visible')
            .type(username, { log: false })
          cy.get('login-form')
            .shadow()
            .find('#password')
            .should('be.visible')
            .type(password, { log: false })
        })
        cy.get('login-form')
          .shadow()
          .find('#submit-btn')
          .should('be.visible')
          .click()
        cy.get('login-form').should('not.exist') // Wait for login to finish
      }
    })
  }

  it('Should have all tests successful', () => {
    loginIfNeeded()

    cy.get('tests-view').shadow().find('#run-btn').should('be.visible').click()

    cy.env(['testingFinishTimeout']).then(({ testingFinishTimeout }) => {
      waitForTestsToFinish(testingFinishTimeout)
    })

    assertNoFailedTests()
  })

  it('Should have all tests successful with debug on', () => {
    loginIfNeeded()

    cy.get('tests-view')
      .shadow()
      .find('#debug-toggle')
      .should('be.visible')
      .click()

    cy.get('tests-view').shadow().find('#run-btn').should('be.visible').click()

    cy.env(['testingFinishTimeout']).then(({ testingFinishTimeout }) => {
      waitForTestsToFinish(testingFinishTimeout)
    })

    assertNoFailedTests()
  })
})

// Record what the app declared and what it rendered. "2 tests passed" says
// nothing about the cards behind them, so a card that never rendered, or ran and
// failed, would read as a pass; sasjs-tests/local-viya/run.mjs compares the two
// lists and fails the run on any difference or any non-passing card.
// `declared` is the suites the app handed its runner; `cards` is the DOM.
// This lives in the spec, not in the shared support file: other specs drive the
// app to states where no card is rendered, and a hook there would fail them.
afterEach(function () {
  cy.get('tests-view').then(($view) => {
    const mode = this.currentTest!.title.includes('debug on')
      ? 'debug'
      : 'normal'
    const view = $view[0] as HTMLElement & {
      testSuites: { name: string; tests: { title: string }[] }[]
    }
    const declared = view.testSuites.flatMap((suite) =>
      suite.tests.map((test) => ({ suite: suite.name, title: test.title }))
    )
    const cards = Array.from(
      view.shadowRoot?.querySelectorAll('test-suite') ?? []
    ).flatMap((suite) =>
      Array.from(
        suite.shadowRoot?.querySelectorAll('test-card') ?? [],
        (card) => ({
          suite: suite.shadowRoot
            ?.querySelector('.header h2')
            ?.textContent?.trim(),
          title: card.shadowRoot
            ?.querySelector('.header h3')
            ?.textContent?.trim(),
          status: card.getAttribute('status'),
          error:
            card.shadowRoot?.querySelector('.error pre')?.textContent?.trim() ||
            null
        })
      )
    )
    cy.writeFile(`cypress/evidence/cards-${mode}.json`, { declared, cards })
  })
})
