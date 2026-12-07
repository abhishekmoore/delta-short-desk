import { createFileRoute } from "@tanstack/react-router";
import { AdminLogin } from "@/components/desk/admin-login";
import { DeskDashboard } from "@/components/desk/dashboard";
import { readDeskGate, readDeskState } from "@/lib/desk/server";

export const Route = createFileRoute("/")({
  loader: async () => {
    const gate = await readDeskGate();
    if (gate.kind !== "desk") return gate;
    const view = await readDeskState();
    return { kind: "desk" as const, adminRequired: gate.adminRequired, view };
  },
  component: Home,
});

function Home() {
  const data = Route.useLoaderData();
  if (data.kind === "login") return <AdminLogin />;
  if (data.kind === "unavailable") return <AdminLogin unavailable />;
  return <DeskDashboard initial={data.view} adminRequired={data.adminRequired} />;
}
