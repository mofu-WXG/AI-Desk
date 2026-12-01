import { useCallback, useEffect, useState } from "react";
import { ConsolePage } from "./pages/ConsolePage";
import { DeskPage } from "./pages/DeskPage";

type RoutePath = "/desk" | "/console";

function normalizeRoute(pathname: string): RoutePath {
  return pathname.startsWith("/console") ? "/console" : "/desk";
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

  const navigate = useCallback((path: string) => {
    const next = normalizeRoute(path);
    if (window.location.pathname !== next) {
      window.history.pushState(null, "", next);
    }
    setRoute(next);
  }, []);

  if (route === "/console") {
    return <ConsolePage onNavigate={navigate} />;
  }
  return <DeskPage onNavigate={navigate} />;
}
