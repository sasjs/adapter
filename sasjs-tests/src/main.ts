import type SASjs from '@sasjs/adapter'

async function loadAdapterClass(): Promise<typeof SASjs> {
  if (import.meta.env.VITE_ADAPTER_FACADE === 'viya') {
    return (await import('@sasjs/adapter/viya'))
      .default as unknown as typeof SASjs
  }
  if (import.meta.env.VITE_ADAPTER_FACADE === 'sas9') {
    return (await import('@sasjs/adapter/sas9'))
      .default as unknown as typeof SASjs
  }
  if (import.meta.env.VITE_ADAPTER_FACADE === 'server') {
    return (await import('@sasjs/adapter/server'))
      .default as unknown as typeof SASjs
  }
  const SASjsModule = await import('@sasjs/adapter')
  const SASjsImport = (SASjsModule as any).default || SASjsModule
  return SASjsImport.default || SASjsImport
}

import { appContext } from './core/AppContext'
import { type ConfigWithCredentials, loadConfig } from './config/loader'
import type { TestSuite } from './types'

// Import custom elements (this registers them)
import './components/LoginForm'
import './components/TestCard'
import './components/TestSuite'
import './components/TestsView'
import './components/RequestsModal'
import type { LoginForm } from './components/LoginForm'
import type { TestsView } from './components/TestsView'
import type { RequestsModal } from './components/RequestsModal'

// Import test suites
// import { basicTests } from './testSuites/Basic'
import { sendArrTests, sendObjTests } from './testSuites/RequestData'
import { fileUploadTests } from './testSuites/FileUpload'
import { computeTests } from './testSuites/Compute'
import { sasjsRequestTests } from './testSuites/SasjsRequests'
import { specialCaseTests } from './testSuites/SpecialCases'
import { executionTasksTests } from './testSuites/executionTasks'

async function init() {
  const appContainer = document.getElementById('app')
  if (!appContainer) {
    console.error('App container not found')
    return
  }

  try {
    // Load config
    const config = await loadConfig()

    // Initialize adapter
    const SASjsClass = await loadAdapterClass()
    const adapter = new SASjsClass(config.sasJsConfig)
    // Publish the fully initialized context only after the session check. Partial
    // context updates notify subscribers and would render a premature login form.
    let isLoggedIn = false
    try {
      const sessionResponse = await adapter.checkSession()
      isLoggedIn = !!sessionResponse?.isLoggedIn
    } catch {
      console.log('No active session, showing login')
    }
    appContext.setState({ adapter, config, isLoggedIn })
  } catch (error) {
    console.error('Failed to initialize app:', error)
    appContainer.innerHTML = `
      <div class="app__error">
        <h1>Initialization Error</h1>
        <p>Failed to load configuration. Please check config.json file.</p>
        <pre>${error}</pre>
      </div>
    `
  }
}

function showLogin(container: HTMLElement) {
  container.innerHTML = ''
  const loginForm = document.createElement('login-form') as LoginForm

  loginForm.addEventListener('login-success', () => {
    const adapter = appContext.getAdapter()
    const config = appContext.getConfig()
    if (adapter && config) {
      showTests(container, adapter, config)
    }
  })

  container.appendChild(loginForm)
}

function showTests(
  container: HTMLElement,
  adapter: SASjs,
  config: ConfigWithCredentials
) {
  const configTyped = config as {
    sasJsConfig: { appLoc: string }
    userName?: string
    password?: string
  }
  const appLoc = configTyped.sasJsConfig.appLoc

  // Build test suites with adapter and credentials
  const testSuites: TestSuite[] = [
    // FIXME: disabled basicTests due to login/logout operations
    // basicTests(adapter, configTyped.userName || '', configTyped.password || ''),
    sendArrTests(adapter, appLoc),
    sendObjTests(adapter),
    specialCaseTests(adapter),
    sasjsRequestTests(adapter),
    fileUploadTests(adapter)
  ]

  // Add tests for SASVIYA only
  if (adapter.getSasjsConfig().serverType === 'SASVIYA') {
    testSuites.push(executionTasksTests(adapter))
    testSuites.push(computeTests(adapter, appLoc))
  }

  container.innerHTML = ''
  const testsView = document.createElement('tests-view') as TestsView
  testsView.testSuites = testSuites

  const requestsModal = document.createElement(
    'requests-modal'
  ) as RequestsModal

  testsView.addEventListener('logout', () => {
    showLogin(container)
  })

  container.appendChild(requestsModal)
  container.appendChild(testsView)
}

// Subscribe to auth changes
appContext.subscribe((state) => {
  const appContainer = document.getElementById('app')
  if (!appContainer) return

  if (!state.isLoggedIn) {
    showLogin(appContainer)
  } else if (state.adapter && state.config) {
    showTests(appContainer, state.adapter, state.config)
  }
})

// Initialize app
init()
