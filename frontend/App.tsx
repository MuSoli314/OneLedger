import { Routes, Route } from 'react-router-dom'
import Layout from './components/Layout'
import HomePage from './pages/HomePage'
import StatsPage from './pages/StatsPage'
import CategoryPage from './pages/CategoryPage'
import SettingsPage from './pages/SettingsPage'
import BillSpacesPage from './pages/BillSpacesPage'

export default function App() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route path="/" element={<HomePage />} />
        <Route path="/stats" element={<StatsPage />} />
        <Route path="/categories" element={<CategoryPage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/spaces" element={<BillSpacesPage />} />
      </Route>
    </Routes>
  )
}
