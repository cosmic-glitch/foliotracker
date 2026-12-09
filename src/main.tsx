import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Routes, Route } from 'react-router-dom'
import { QueryClientProvider } from '@tanstack/react-query'
import { Analytics } from '@vercel/analytics/react'
import { queryClient } from './lib/queryClient'
import { ThemeProvider } from './context/ThemeContext'
import { ExtendedHoursProvider } from './context/ExtendedHoursContext'
import { TimeframeProvider } from './context/TimeframeContext'
import { BenchmarksProvider } from './context/BenchmarksContext'
import { ToastProvider } from './context/ToastContext'
import './index.css'
import App from './App.tsx'
import { ScrollToTop } from './components/ScrollToTop.tsx'
import { LandingPage } from './pages/LandingPage.tsx'
import { CreatePortfolio } from './pages/CreatePortfolio.tsx'
import { EditPortfolio } from './pages/EditPortfolio.tsx'
import { AnalyticsDashboard } from './pages/AnalyticsDashboard.tsx'
import { ComparePage } from './pages/ComparePage.tsx'
import { PortfolioHistory, MyHistoryRedirect } from './pages/PortfolioHistory.tsx'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeProvider>
      <ExtendedHoursProvider>
        <TimeframeProvider>
          <BenchmarksProvider>
            <ToastProvider>
              <QueryClientProvider client={queryClient}>
                <BrowserRouter>
                  <ScrollToTop />
                  <Routes>
                    <Route path="/" element={<LandingPage />} />
                    <Route path="/create" element={<CreatePortfolio />} />
                    <Route path="/analytics" element={<AnalyticsDashboard />} />
                    {/* No ordering constraint needed: react-router v7 ranks static
                        segments above dynamic ones, so /compare always wins over
                        /:portfolioId. (api/portfolios.ts reserves the id too.) */}
                    <Route path="/compare" element={<ComparePage />} />
                    <Route path="/history" element={<MyHistoryRedirect />} />
                    <Route path="/:portfolioId/edit" element={<EditPortfolio />} />
                    <Route path="/:portfolioId/history" element={<PortfolioHistory />} />
                    <Route path="/:portfolioId" element={<App />} />
                  </Routes>
                  <Analytics />
                </BrowserRouter>
              </QueryClientProvider>
            </ToastProvider>
          </BenchmarksProvider>
        </TimeframeProvider>
      </ExtendedHoursProvider>
    </ThemeProvider>
  </StrictMode>,
)
