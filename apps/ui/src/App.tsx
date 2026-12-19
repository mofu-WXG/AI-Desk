import { useCallback, useEffect, useState } from "react";
import { ConsolePage } from "./pages/ConsolePage";
import { DeskPage } from "./pages/DeskPage";
import { PadPage } from "./pages/PadPage";

type RoutePath = "/desk" | "/console" | "/pad";

function normalizeRoute(pathname: string): RoutePath {
  if (pathname.startsWith("/console")) return "/console";
  if (pathname.startsWith("/pad")) return "/pad";
  return "/desk";
}

export function App() {
  const [route, setRoute] = useState<RoutePath>(() => normalizeRoute(window.location.pathname));

  useEffect(() => {
    if (window.location.pathname === "/") {
      window.history.replaceState(null, "", "/desk");
    }
    const onPopState = () => {
      setRoute(normalizeRoute(window.location.pathname));
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const navigate = useCallback((target: string) => {
    const hashIndex = target.indexOf("#");
    const rawPath = hashIndex >= 0 ? target.slice(0, hashIndex) : target;
    const hash = hashIndex >= 0 ? target.slice(hashIndex) : "";
    const next = normalizeRoute(rawPath);
    const nextUrl = `${next}${hash}`;
    const prevHash = window.location.hash;
    if (`${window.location.pathname}${prevHash}` !== nextUrl) {
      window.history.pushState(null, "", nextUrl);
    }
    setRoute(next);
    if (hash && hash !== prevHash) {
      window.dispatchEvent(new Event("hashchange"));
    }
  }, []);

  if (route === "/console") {
    return <ConsolePage onNavigate={navigate} />;
  }
  if (route === "/pad") {
    return <PadPage onNavigate={navigate} />;
  }
  return <DeskPage onNavigate={navigate} />;
}
