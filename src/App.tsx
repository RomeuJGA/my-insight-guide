import { Component, lazy, Suspense, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import Index from "./pages/Index.tsx";
import PrivateGate from "./components/PrivateGate";

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  render() {
    if (this.state.error) {
      return (
        <div className="min-h-screen flex items-center justify-center p-8 bg-background">
          <div className="max-w-lg space-y-3">
            <p className="font-medium text-destructive">Erro de renderização</p>
            <pre className="text-xs bg-muted rounded-xl p-4 overflow-auto whitespace-pre-wrap">
              {(this.state.error as Error).message}
              {"\n\n"}
              {(this.state.error as Error).stack}
            </pre>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

// Heavy pages loaded lazily — users visit one at a time
const NotFound = lazy(() => import("./pages/NotFound.tsx"));
const Auth = lazy(() => import("./pages/Auth.tsx"));
const ResetPassword = lazy(() => import("./pages/ResetPassword.tsx"));
const Admin = lazy(() => import("./pages/Admin.tsx"));
const Credits = lazy(() => import("./pages/Credits.tsx"));
const MyMessages = lazy(() => import("./pages/MyMessages.tsx"));
const Events = lazy(() => import("./pages/Events.tsx"));
const Renewal = lazy(() => import("./pages/Renewal.tsx"));
const MailPrefs = lazy(() => import("./pages/MailPrefs.tsx"));
const Terms = lazy(() => import("./pages/legal/Terms.tsx"));
const Privacy = lazy(() => import("./pages/legal/Privacy.tsx"));
const Refunds = lazy(() => import("./pages/legal/Refunds.tsx"));
const About = lazy(() => import("./pages/About.tsx"));
const Contact = lazy(() => import("./pages/Contact.tsx"));

const queryClient = new QueryClient();

const App = () => (
  <QueryClientProvider client={queryClient}>
    <TooltipProvider>
      <Toaster />
      <Sonner />
      <PrivateGate>
      <BrowserRouter>
        <ErrorBoundary>
        <Suspense fallback={<div className="min-h-screen flex items-center justify-center"><span className="text-sm text-muted-foreground">A carregar…</span></div>}>
          <Routes>
            <Route path="/" element={<Index />} />
            <Route path="/auth" element={<Auth />} />
            <Route path="/reset-password" element={<ResetPassword />} />
            <Route path="/admin" element={<Admin />} />
            <Route path="/credits" element={<Credits />} />
            <Route path="/my-messages" element={<MyMessages />} />
            <Route path="/eventos" element={<Events />} />
            <Route path="/renovacao/:token" element={<Renewal />} />
            <Route path="/avisos/:token" element={<MailPrefs />} />
            <Route path="/sobre" element={<About />} />
            <Route path="/contacto" element={<Contact />} />
            <Route path="/legal/termos" element={<Terms />} />
            <Route path="/legal/privacidade" element={<Privacy />} />
            <Route path="/legal/reembolsos" element={<Refunds />} />
            <Route path="*" element={<NotFound />} />
          </Routes>
        </Suspense>
        </ErrorBoundary>
      </BrowserRouter>
      </PrivateGate>
    </TooltipProvider>
  </QueryClientProvider>
);

export default App;
