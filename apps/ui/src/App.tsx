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
  if (route === "/pad") {
    return <PadPage onNavigate={navigate} />;
  }
  return <DeskPage onNavigate={navigate} />;
}
