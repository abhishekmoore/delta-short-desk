import { createFileRoute } from "@tanstack/react-router";
import { DeskDashboard } from "@/components/desk/dashboard";
import { readDeskState } from "@/lib/desk/server";

export const Route = createFileRoute("/")({
  loader: () => readDeskState(),
  component: Home,
});

function Home() {
  const initial = Route.useLoaderData();
  return <DeskDashboard initial={initial} />;
}
