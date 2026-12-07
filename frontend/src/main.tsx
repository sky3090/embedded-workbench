import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode, Suspense, lazy } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import Layout from "./components/Layout";
import "./index.css";
import Overview from "./pages/Overview";
import Projects from "./pages/Projects";
import Requirements from "./pages/Requirements";

// 源码浏览带 Monaco（约 4 MB），按需加载
const Source = lazy(() => import("./pages/Source"));
const Builds = lazy(() => import("./pages/Builds"));
const Tests = lazy(() => import("./pages/Tests"));
const Releases = lazy(() => import("./pages/Releases"));
const Knowledge = lazy(() => import("./pages/Knowledge"));
const Toolbox = lazy(() => import("./pages/Toolbox"));
const Assistant = lazy(() => import("./pages/Assistant"));
const Can = lazy(() => import("./pages/Can"));
const Replay = lazy(() => import("./pages/Replay"));
const Terminal = lazy(() => import("./pages/Terminal"));
const Analysis = lazy(() => import("./pages/Analysis"));
const Env = lazy(() => import("./pages/Env"));
const page = (el: React.ReactNode) => <Suspense fallback={<div className="p-10 text-sm text-muted">加载中…</div>}>{el}</Suspense>;

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 5000, refetchOnWindowFocus: true, retry: 1 } },
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <Routes>
          <Route element={<Layout />}>
            <Route index element={<Overview />} />
            <Route path="projects" element={<Projects />} />
            <Route path="requirements" element={<Requirements />} />
            <Route
              path="source"
              element={
                <Suspense fallback={<div className="p-10 text-sm text-muted">加载编辑器…</div>}>
                  <Source />
                </Suspense>
              }
            />
            <Route
              path="builds"
              element={
                <Suspense fallback={<div className="p-10 text-sm text-muted">加载中…</div>}>
                  <Builds />
                </Suspense>
              }
            />
            <Route path="tests" element={page(<Tests />)} />
            <Route path="releases" element={page(<Releases />)} />
            <Route path="knowledge" element={page(<Knowledge />)} />
            <Route path="toolbox" element={page(<Toolbox />)} />
            <Route path="assistant" element={page(<Assistant />)} />
            <Route path="can" element={page(<Can />)} />
            <Route path="replay" element={page(<Replay />)} />
            <Route path="terminal" element={page(<Terminal />)} />
            <Route path="analysis" element={page(<Analysis />)} />
            <Route path="env" element={page(<Env />)} />
            <Route path="*" element={<Overview />} />
          </Route>
        </Routes>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
