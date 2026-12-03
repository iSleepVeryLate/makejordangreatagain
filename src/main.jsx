import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import App from './App.jsx'
import { AuthProvider } from './context/AuthContext.jsx'
import { PresenceProvider } from './context/PresenceContext.jsx'
import { ToastProvider } from './context/ToastContext.jsx'
import { LanguageProvider } from './context/LanguageContext.jsx'
import { NotificationsProvider } from './context/NotificationsContext.jsx'
import { registerSW } from './lib/registerSW.js'
import { installStaleChunkRecovery, consumeStaleReload } from './lib/staleChunk.js'
import { installGlobalReporting, reportEvent } from './lib/report.js'
import './styles/fonts.css'
import './styles/landing.css'
import './styles/app.css'
import './styles/resources.css'
import './styles/shop.css'
import './styles/mundass.css'
import './styles/rtl.css'

// Before first render: a tab left open across a deploy reloads itself once
// instead of erroring, and uncaught errors get recorded (see the two modules).
installStaleChunkRecovery()
installGlobalReporting()
if (consumeStaleReload()) reportEvent('stale_reload', 'recovered after a deploy')

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <BrowserRouter>
      <AuthProvider>
        <PresenceProvider>
          <ToastProvider>
            <LanguageProvider>
              <NotificationsProvider>
                <App />
              </NotificationsProvider>
            </LanguageProvider>
          </ToastProvider>
        </PresenceProvider>
      </AuthProvider>
    </BrowserRouter>
  </React.StrictMode>,
)

registerSW()
