import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import './index.css'
import App from './App'
import { AuthProvider, useAuth } from './contexts/AuthContext'
import { CategoryProvider } from './contexts/CategoryContext'
import { SettingsProvider } from './contexts/SettingsContext'
import { HomeFilterProvider } from './contexts/HomeFilterContext'
import LoginPage from './components/LoginPage'

/** 登录守卫：未登录只显示登录页；登录后才挂载会读数据的 Provider 和主界面 */
function Gate() {
  const { user, loading } = useAuth()

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center text-slate-400 text-sm">
        正在加载…
      </div>
    )
  }
  if (!user) return <LoginPage />

  return (
    <CategoryProvider>
      <SettingsProvider>
        <HomeFilterProvider>
          <App />
        </HomeFilterProvider>
      </SettingsProvider>
    </CategoryProvider>
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <AuthProvider>
        <Gate />
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>,
)
