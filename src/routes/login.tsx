import { createFileRoute, Navigate } from "@tanstack/react-router";
import { AdminLogin } from "@/components/desk/admin-login";
import { readDeskGate } from "@/lib/desk/server";

export const Route = createFileRoute("/login")({
  loader: () => readDeskGate(),
  component: LoginPage,
});

function LoginPage() {
  const gate = Route.useLoaderData();
  if (gate.kind === "desk" && gate.adminRequired) return <Navigate to="/" />;
  if (gate.kind === "desk") {
    return (
      <main className="mx-auto grid min-h-screen max-w-md place-items-center px-4">
        <p className="text-sm text-muted">Private admin is not enabled on this process.</p>
      </main>
    );
  }
  return <AdminLogin unavailable={gate.kind === "unavailable"} />;
}
