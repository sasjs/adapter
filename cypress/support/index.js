// ***********************************************************
// This example support/index.js is processed and
// loaded automatically before your test files.
//
// This is a great place to put global configuration and
// behavior that modifies Cypress.
//
// You can change the location of this file or turn off
// automatically serving support files with the
// 'supportFile' configuration option.
//
// You can read more here:
// https://on.cypress.io/configuration
// ***********************************************************

// Import commands.js using ES2015 syntax:
import './commands'

// Alternatively you can use CommonJS syntax:
// require('./commands')

// Record every card's outcome. "2 tests passed" says nothing about the 53 cards
// behind them, so a card that never ran, or ran and failed, would read as a
// pass; sasjs-tests/local-viya/run.mjs fails the run on any non-passing card.
afterEach(function () {
  cy.get('test-card').then((cards) => {
    const mode = this.currentTest.title.includes('debug on')
      ? 'debug'
      : 'normal'
    const data = Array.from(cards, (card) => ({
      title: card.shadowRoot?.querySelector('.header h3')?.textContent?.trim(),
      status: card.getAttribute('status'),
      error:
        card.shadowRoot?.querySelector('.error pre')?.textContent?.trim() ||
        null
    }))
    cy.writeFile(`cypress/evidence/cards-${mode}.json`, data)
  })
})
