import { BrowserRouter } from 'react-router'
import { AuthProvider } from './auth/AuthProvider'
import { AppRoutes } from './AppRoutes'
import { DemoFrame } from './demo/DemoLabel'

export default function App() {
  return (
    <DemoFrame>
      <AuthProvider>
        <BrowserRouter>
          <AppRoutes />
        </BrowserRouter>
      </AuthProvider>
    </DemoFrame>
  )
}
