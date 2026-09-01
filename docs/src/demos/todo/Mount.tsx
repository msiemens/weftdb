/*
 * The todo demo, mounted as an Astro island.
 *
 * `demos/todo-list/src/main.tsx` is the standalone version of this file. It finds
 * `#root` and renders the same tree; here Astro owns the root, so what is left
 * is opening the database and handing it to `App`. Nothing else, so what a
 * reader sees at `/demos/todo` is the same application `pnpm demo` runs
 * instead of a second copy that can drift.
 *
 * `openTodoApp(window)` starts this tab's storage worker and opens its database,
 * so it runs only in the browser and does not answer straight away. The route
 * mounts this with `client:only="react"` for the first reason, and the second
 * is why the database arrives through an effect instead of out of the render
 * body.
 *
 * The promise is kept per module instead of per component. Opening twice in
 * one tab would be two calls contending for one Web Lock under one namespace,
 * which is what a `StrictMode` remount would do.
 */
import { StrictMode, useEffect, useState, type ReactNode } from "react";
import { WeftProvider } from "weftdb-react";
import { App } from "weftdb-demo-todo/app";
import { openTodoApp, type TodoApp } from "weftdb-demo-todo";
import "weftdb-demo-todo/style.css";

let opening: Promise<TodoApp> | undefined;

export default function TodoDemo(): ReactNode {
  const [app, setApp] = useState<TodoApp | undefined>(undefined);

  useEffect(() => {
    let live = true;
    opening ??= openTodoApp(window);
    void opening.then((opened) => {
      if (live) setApp(opened);
    });
    return () => {
      live = false;
    };
  }, []);

  if (app === undefined) return <p className="empty">Opening this device's database…</p>;

  return (
    <StrictMode>
      <WeftProvider database={app.db}>
        <App app={app} />
      </WeftProvider>
    </StrictMode>
  );
}
