import { useState, useCallback, useEffect } from "react";
import "./index.css";
import { useAuth, useTable, useOfflineStatus, rowId, type Row } from "./hooks";
import { client, isNetworkDown, onNetworkChange, setNetworkDown } from "./client";

/** What to show for a caught error: its message, or `fallback` when it has none. */
function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

// ===== Logo =====
// The real Corabase mark — copied verbatim from the console's CorabaseLogo.tsx.
function CorabaseLogo({ size = 36 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      version="1.1"
      viewBox="112.1405 1079.711 306.058 306.058"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path fill="#34b6d9" d="M237.01 1087.234a56 56 0 0 1 56.07 0l83.819 48.473a56 56 0 0 1 27.965 48.477v97.108a56 56 0 0 1-27.965 48.477l-83.819 48.473a56 56 0 0 1-56.07 0l-83.818-48.473a56 56 0 0 1-27.965-48.477v-97.108a56 56 0 0 1 27.965-48.477Z"/>
      <path fill="#358fd8" d="M264.64 1286.718c27.352 0 49.525 22.173 49.525 49.526 0 27.352-22.173 49.525-49.525 49.525-27.353 0-49.526-22.173-49.526-49.525Z"/>
      <path fill="#ff9197" d="M174.941 1131.547c27.352 0 49.526 22.174 49.526 49.526s-22.174 49.526-49.526 49.526-49.526-22.174-49.526-49.526Z"/>
      <path fill="#358fd8" d="M355.338 1131.547c27.352 0 49.526 22.174 49.526 49.526s-22.174 49.526-49.526 49.526-49.526-22.174-49.526-49.526Z"/>
      <path fill="#fe9197" d="M125.227 1196.44v-14.661c0-13.35 7.55-20.303 17.99-18.168l56.424 31.13 2.72 1.572 27.643 31.545 35.193 30.52q.173 1.522.229 3.013l-54.046-11.395-28.464-26.045Z"/>
      <path fill="#013afd" d="M151.207 1328.696c-14.348-8.285-25.98-28.432-25.98-45v-35.214l11.299-.401c.614.866 34.062 48.973 34.606 49.656.394.495 22.156 40.224 34.409 62.328Z"/>
      <path fill="#2c09d1" d="m211.38 1249.996 30.436 6.417 9.53 9.1-2.926 15.797 16.939 30.08-14.049 6.672-35.072-10.288-33.83-61.32 9.09-.323Z"/>
      <path fill="#2ac1cf" d="M240.774 1380.37a34 34 0 0 1-1.304-.716l-16.141-9.319-49.383-74.238 29.211 7.839Z"/>
      <path fill="#2c42d0" d="m173.359 1219.393 9.557 4.558 28.464 26.045-19.883-3.865-12.782.453-31.643-13.936-15.11-11.819Z"/>
      <path fill="#8b66ed" d="M257.113 1381.863c-4.336 2.13-10.043 1.783-16.34-1.493l-37.616-76.434 13.081 3.838Z"/>
      <path fill="#2c09d1" d="m145.888 1247.749 7.224-.257 23.615 41.804 11.98 1.728-24.421-43.544-.014-.383 10.725-.38 28.16 57.219-29.211-7.839-7.37-11.08Z"/>
      <path fill="#2ac1cf" d="M265.451 1311.554v53.1q0 .255-.004.505l-.25-.26-29.148-38.794-6.308-14.37 21.57 6.328 14.048-6.672Z"/>
      <path fill="#fd485f" d="m223.329 1370.335-17.788-10.27c-12.253-22.104-34.015-61.833-34.41-62.328-.543-.683-33.991-48.79-34.605-49.656l9.362-.332 20.688 37.269Z"/>
      <path fill="#2d42d0" d="m202.362 1196.313 37.108 21.424c13.11 7.57 23.953 25.043 25.727 40.641l-35.193-30.52Z"/>
      <path fill="#2b0ad1" d="M265.447 1365.16c-.095 6.58-2.056 11.56-5.304 14.604l-39.936-70.826 9.534 2.797 6.308 14.37 29.148 38.794Z"/>
      <path fill="#fe9196" d="M125.227 1240.59v-16.4l21.845 8.458 31.643 13.936-35.367 1.255Z"/>
      <path fill="#8b66ed" d="m174.997 1246.716 7.411-.263 33.83 61.32-13.08-3.837Z"/>
      <path fill="#2cc5d2" d="m153.112 1247.492 11.16-.395.014.383 24.421 43.544-11.98-1.728Z"/>
      <path fill="#fc4962" d="M125.227 1224.19v-8.878l30.211-4.464 17.92 8.545-41.396 1.436 15.11 11.82Z"/>
      <path fill="#fe475f" d="M265.451 1292.508v18.84l-.092.043-16.939-30.08 2.927-15.799.214.206Z"/>
      <path fill="#2d43cd" d="M125.227 1215.312v-18.871l30.211 14.407Z"/>
      <path fill="#2ac4d1" d="M260.143 1379.764a12.5 12.5 0 0 1-3.03 2.099l-40.875-74.09 3.969 1.165Z"/>
      <path fill="#fe475f" d="M265.426 1261.391q.025.677.025 1.346v16.241l-13.89-13.26-.186-.36-.028.154-9.53-9.099Z"/>
      <path fill="#40b6d9" d="M265.451 1278.978v13.53c-4.95-9.535-12.604-24.31-13.89-26.79Z"/>
      <path fill="#013afd" d="M125.227 1248.482v-7.892l18.12 7.249Z"/>
      <path fill="#fe9197" d="M143.217 1163.611c2.517.515 5.203 1.558 7.99 3.168l48.434 27.963Z"/>
      <path fill="#fec404" d="m251.347 1265.512.028-.154.186.36Z"/>
      <path fill="#c9ccd2" d="M265.451 1311.347v.207l-.092-.163Z"/>
      <path fill="#2fc7d5" d="M383.274 1164.17a31 31 0 0 1-3.887 2.64l-2.59 1.495-95.242 18.988-50.727-18.022 25.55-32.892 63.642 26.919-61.075-31.394Z"/>
      <path fill="#320fdd" d="m215.866 1112.967 18.535-16.15 5.766 32.704 16.212 6.858-25.551 32.892-57.218-19.484Z"/>
      <path fill="#fd4a61" d="m305.806 1094.328 73.58 42.482c7.16 4.134 10.748 9.55 10.757 14.968l-40.264-5.624-25.491-7.867-33.1-30.491-18.842-4.065Z"/>
      <path fill="#fec504" d="M388.516 1158.077c-1.145 2.145-2.892 4.205-5.242 6.093l-124.33-32.266 6.47-29.689 25.874 5.58 33.1 30.492Z"/>
      <path fill="#320fdd" d="m179.744 1183.464-26.935-15.551 18.147-15.813 55.184 23.206-15.732 20.252Z"/>
      <path fill="#33b6d9" d="m358.403 1178.925-52.998 30.599-44.794-17.995 89.572-18.117Z"/>
      <path fill="#fd4a63" d="m234.401 1096.817 12.723-11.087 19.395 11.42-7.574 34.754 61.075 31.394-79.853-33.777Z"/>
      <path fill="#fe9197" d="m152.809 1167.913-1.91-1.103c-10.42-6.016-13.273-14.747-8.558-22.25l56.907-27.791 15.854-3.136Z"/>
      <path fill="#8b69f1" d="m305.405 1209.524-14.281 8.245c-5.252 3.032-11.697 4.954-18.462 5.767l-43.574-25.631 31.523-6.376Z"/>
      <path fill="#3015d8" d="M252.294 1080.973c13.06-2.81 28.331-1.183 38.83 4.879l14.682 8.476-33.36 9.403-7.031-1.516 1.104-5.064-19.395-11.42Z"/>
      <path fill="#2c0ace" d="M239.162 1085.852c3.85-2.223 8.342-3.85 13.132-4.88l-37.192 32.66-15.854 3.137-56.907 27.791c1.777-2.828 4.63-5.482 8.559-7.75Z"/>
      <path fill="#2fc7d5" d="m229.088 1197.905-8.773 1.774-9.907-4.121 15.732-20.252 37.462 15.618Z"/>
      <path fill="#33b6d9" d="M272.662 1223.536c-11.721 1.407-24.402-.515-33.5-5.767l-28.093-16.22 18.019-3.644Z"/>
      <path fill="#fe9197" d="m264.078 1190.828-.476.096-37.462-15.618 4.688-6.035 50.727 18.022ZM170.956 1152.1l2.654-2.313 57.218 19.484-4.688 6.035Z"/>
      <path fill="#30c3d9" d="M390.143 1151.778c.01 2.125-.533 4.25-1.627 6.3l-38.637-11.924Z"/>
      <path fill="#ff4c60" d="m211.07 1201.55-31.326-18.086 40.57 16.215Z"/>
      <path fill="#2d08d0" d="m376.798 1168.305-18.395 10.62-8.22-5.513Z"/>
      <path fill="#2fc7d5" d="M264.887 1262.737c0-16.568 11.632-36.715 25.98-45l40.425-23.339 11.932 35.4-25.718 46.274-26.284-2.855-1.382.145-1.411-.146-23.542.675Z"/>
      <path fill="#32abd6" d="M383.486 1164.684c2.376-.909 4.642-1.382 6.752-1.446l-7.859 43.045-.292 5.18 8.911 13.519 5.344-41.78 4.102-15.889c2.942 3.164 4.667 8.084 4.667 14.466v91.585h-1.324c-1.104 3.308-34.555 60.887-34.486 61.007l-21.13 12.2 8.305-32.902-10.115 14.693 10.115-20.342 47.315-78.499-7.45 6.694-15.674 18.243 2.62-89.698.155-.059Z"/>
      <path fill="#2eabd6" d="m324.54 1360.214-33.672 19.44c-13.695 7.907-24.915 2.15-25.91-12.796l8.385-12.077 47.855-71.354 7.12-26.81 5.119-9.209.57 31.212-13.987 50.442 6.42-5.847-2.408 22.126.459 8.254Z"/>
      <path fill="#8b65f0" d="M264.959 1366.858a33 33 0 0 1-.072-2.204v-88.582l24.953-2.71 26.235 2.554 1.43.156 10.813-19.454-7.12 26.81-47.855 71.353Z"/>
      <path fill="#fd4861" d="m378.764 1192.394 3.89-5.923c-1.987-.058-4.42 64.146-4.402 65.055.019.91-5.901 22.365-5.901 22.365l-17.658 29.778-14.983 14.696 9.72-45.149.036-1.115 6.455-7.894Z"/>
      <path fill="#32abd6" d="m377.832 1167.529.229-.133.703 24.998-22.843 71.813-6.455 7.894.572-17.63-3.443-30.74Z"/>
      <path fill="#8c66ef" d="m328.775 1297.488.034-.126 20.657-25.261-.036 1.115-9.72 45.15 14.983-14.697-13.8 22.045-16.86 19.627 2.407-22.126-6.42 5.847Z"/>
      <path fill="#2c08d3" d="m331.292 1194.398 27.203-15.705 5.51 13.714-20.781 37.391Z"/>
      <path fill="#300bd2" d="m324.491 1353.595-.459-8.254 16.861-19.627 13.8-22.045 17.658-29.778 20.08-31.948 3.91-5.728 7.45-6.694-47.315 78.5-10.115 20.341-21.821 31.852Z"/>
      <path fill="#2c08d3" d="m333.437 1247.408 13.158-23.676 3.443 30.738-4.056 14.678-14.316 17.914 2.34-8.442Z"/>
      <path fill="#8b68ef" d="M405.111 1273.364v10.332c0 16.568-11.632 36.715-25.98 45l-9.83 5.675c-.07-.12 33.382-57.7 34.486-61.007Z"/>
      <path fill="#fec504" d="M390.238 1163.238c4.109-.125 7.625 1.3 10.206 4.075l-4.102 15.89-5.344 41.779-8.91-13.518.291-5.18Z"/>
      <path fill="#300bd2" d="m348.171 1346.57-23.631 13.644 31.936-46.545Z"/>
      <path fill="#348fd8" d="M372.35 1273.891s5.921-21.455 5.902-22.365 2.415-65.113 4.402-65.055l-1.987 67.987 15.675-18.243-3.91 5.728Z"/>
      <path fill="#32abd6" d="m358.495 1178.693 19.337-11.164-13.827 24.878Z"/>
      <path fill="#fd4861" d="m331.391 1288.05.275-.988 14.316-17.914 4.056-14.678-.572 17.63-20.657 25.262Z"/>
      <path fill="#c9ccd2" fillOpacity=".579" d="m378.06 1167.396 1.07-.617a31 31 0 0 1 4.158-2.019l-.634 21.71-3.89 5.924Z"/>
      <path fill="#2fc7d5" d="M264.887 1276.072v-2.18l23.542-.676 1.411.146Z"/>
      <path fill="#8b65f0" d="m291.193 1273.502-1.353-.14 1.382-.145 24.853 2.7Z"/>
    </svg>
  );
}

// ===== Toast ====
function ToastContainer({ toasts }: { toasts: { id: number; message: string; type: "success" | "error" }[] }) {
  return (
    <div className="toast-container">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.type}`}>
          {t.type === "success" ? "✓" : "✗"} {t.message}
        </div>
      ))}
    </div>
  );
}

// ===== Auth Screen =====
function AuthScreen({ onAuth }: { onAuth: () => void }) {
  const { signIn, signUp } = useAuth();
  const [mode, setMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("admin@demo.com");
  const [password, setPassword] = useState("Demo-admin-123");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      if (mode === "login") {
        await signIn(email, password);
      } else {
        await signUp(email, password, name);
      }
      onAuth();
    } catch (err) {
      setError(errorMessage(err, "Authentication failed"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="auth-page">
      <div className="auth-container">
        {/* Left branded panel */}
        <div className="auth-hero">
          <div className="auth-hero-orb auth-hero-orb-1"/>
          <div className="auth-hero-orb auth-hero-orb-2"/>
          <div className="auth-hero-orb auth-hero-orb-3"/>
          <div className="auth-hero-content">
            <div className="auth-hero-logo">
              <CorabaseLogo size={42} />
              <span className="auth-hero-logo-text">Corabase</span>
            </div>
            <h1 className="auth-hero-title">Build faster.<br/>Ship&nbsp;smarter.</h1>
            <p className="auth-hero-desc">
              The open-source backend platform for modern applications. Query data, manage users, and scale effortlessly.
            </p>
            <div className="auth-hero-features">
              <div className="auth-hero-feature">
                <span className="auth-hero-feature-icon">⚡</span>
                <div>
                  <strong>Real-time by default</strong>
                  <span>Live subscriptions out of the box</span>
                </div>
              </div>
              <div className="auth-hero-feature">
                <span className="auth-hero-feature-icon">🔒</span>
                <div>
                  <strong>Secure & extensible</strong>
                  <span>Row-level security & custom auth</span>
                </div>
              </div>
              <div className="auth-hero-feature">
                <span className="auth-hero-feature-icon">🚀</span>
                <div>
                  <strong>Developer-first SDK</strong>
                  <span>Fluent API with full TypeScript support</span>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Right form panel */}
        <div className="auth-form-panel">
          <div className="auth-form-wrapper">
            <div className="auth-mode-tabs">
              <button
                className={`auth-mode-tab ${mode === "login" ? "active" : ""}`}
                onClick={() => setMode("login")}
                type="button"
              >
                Sign In
              </button>
              <button
                className={`auth-mode-tab ${mode === "register" ? "active" : ""}`}
                onClick={() => setMode("register")}
                type="button"
              >
                Create Account
              </button>
            </div>

            <h2 className="auth-title">
              {mode === "login" ? "Welcome back" : "Get started"}
            </h2>
            <p className="auth-subtitle">
              {mode === "login"
                ? "Enter your credentials to access your project"
                : "Create your account to start building"}
            </p>

            {error && (
              <div className="auth-error">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="7" stroke="currentColor" strokeWidth="1.5"/><path d="M8 4.5v4M8 10.5v.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
                {error}
              </div>
            )}

            <form onSubmit={handleSubmit} className="auth-form">
              {mode === "register" && (
                <div className="form-group">
                  <label className="form-label">Full Name</label>
                  <div className="input-with-icon">
                    <svg className="input-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
                    <input
                      className="form-input form-input-icon"
                      type="text"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="Jane Doe"
                    />
                  </div>
                </div>
              )}

              <div className="form-group">
                <label className="form-label">Email Address</label>
                <div className="input-with-icon">
                  <svg className="input-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>
                  <input
                    className="form-input form-input-icon"
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@example.com"
                    required
                  />
                </div>
              </div>

              <div className="form-group">
                <label className="form-label">Password</label>
                <div className="input-with-icon">
                  <svg className="input-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
                  <input
                    className="form-input form-input-icon form-input-password"
                    type={showPassword ? "text" : "password"}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="••••••••"
                    required
                  />
                  <button
                    type="button"
                    className="input-toggle-password"
                    onClick={() => setShowPassword(!showPassword)}
                    tabIndex={-1}
                  >
                    {showPassword ? (
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>
                    ) : (
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
                    )}
                  </button>
                </div>
              </div>

              <button
                className="btn btn-primary auth-submit"
                type="submit"
                disabled={loading}
              >
                {loading ? (
                  <span className="spinner spinner-sm"/>
                ) : mode === "login" ? (
                  <>
                    Sign In
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>
                  </>
                ) : (
                  <>
                    Create Account
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>
                  </>
                )}
              </button>
            </form>

            <div className="auth-footer">
              {mode === "login" ? (
                <>Don&apos;t have an account?{" "}<a onClick={() => setMode("register")}>Create one</a></>
              ) : (
                <>Already have an account?{" "}<a onClick={() => setMode("login")}>Sign in</a></>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ===== Table View =====
function TableView({ slug, label }: { slug: string; label: string }) {
  const [page, setPage] = useState(1);
  const { data, meta, loading, fromCache, hasPendingWrites, refetch } = useTable(slug, { limit: 15,
page });
  const [editingEntity, setEditingEntity] = useState<Row | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [toasts, setToasts] = useState<{ id: number; message: string; type: "success" | "error" }[]>([]);

  const toast = useCallback((message: string, type: "success" | "error" = "success") => {
    const id = Date.now();
    setToasts((t) => [...t, { id,
message,
type }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 3000);
  }, []);

  // Rows are flat: the columns are the row's own keys, minus the id.
  const columns = data.length > 0
    ? Object.keys(data[0]).filter((key) => key !== "id").slice(0, 6)
    : [];

  const handleDelete = async (id: string | number) => {
    if (!confirm("Delete this record?")) return;
    try {
      await client.data.table(slug).delete(id);
      toast("Record deleted");
      refetch();
    } catch (err) {
      toast(errorMessage(err, "Request failed"), "error");
    }
  };

  const handleSave = async (values: Row, id?: string | number) => {
    try {
      if (id !== undefined) {
        await client.data.table(slug).update(id, values);
        toast("Record updated");
      } else {
        await client.data.table(slug).create(values);
        toast("Record created");
      }
      setEditingEntity(null);
      setShowCreate(false);
      refetch();
    } catch (err) {
      toast(errorMessage(err, "Request failed"), "error");
    }
  };

  const totalPages = Math.max(1, Math.ceil(meta.total / 15));

  return (
    <>
      <div className="page-header">
        <div>
          <h2 className="page-title">{label}</h2>
          <p className="page-subtitle">
            {meta.total} records · page {page} of {totalPages}
            {fromCache && <span className="page-subtitle-note"> · from the local database</span>}
            {hasPendingWrites && <span className="page-subtitle-note"> · unsaved changes</span>}
          </p>
        </div>
        <button className="btn btn-primary" onClick={() => setShowCreate(true)}>+ Add {label.slice(0, -1)}</button>
      </div>

      <div className="table-container">
        <table>
          <thead>
            <tr>
              <th>ID</th>
              {columns.map((col) => (
                <th key={col}>{col.replace(/_/g, " ")}</th>
              ))}
              <th style={{ width: 100 }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr>
                <td colSpan={columns.length + 2}>
                  <div className="loading-center"><span className="spinner"/> Loading…</div>
                </td>
              </tr>
            )}
            {!loading && data.length === 0 && (
              <tr>
                <td colSpan={columns.length + 2}>
                  <div className="table-empty">No records found. Click &quot;Add&quot; to create one.</div>
                </td>
              </tr>
            )}
            {!loading && data.map((row) => (
              <tr key={rowId(row)}>
                <td className="cell-id">{rowId(row)}</td>
                {columns.map((col) => (
                  <td key={col}>{renderCellValue(row[col], col)}</td>
                ))}
                <td>
                  <div className="btn-group">
                    <button className="btn btn-secondary btn-sm" onClick={() => setEditingEntity(row)}>Edit</button>
                    <button className="btn btn-danger btn-sm" onClick={() => handleDelete(rowId(row))}>✕</button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        {totalPages > 1 && (
          <div className="table-pagination">
            <button className="btn btn-secondary btn-sm" disabled={page === 1} onClick={() => setPage(page - 1)}>← Prev</button>
            <span>{page} / {totalPages}</span>
            <button className="btn btn-secondary btn-sm" disabled={!meta.hasMore} onClick={() => setPage(page + 1)}>Next →</button>
          </div>
        )}
      </div>

      {(editingEntity || showCreate) && (
        <EntityDialog
          row={editingEntity}
          slug={slug}
          columns={editingEntity ? Object.keys(editingEntity).filter((key) => key !== "id") : columns}
          onSave={handleSave}
          onClose={() => { setEditingEntity(null); setShowCreate(false); }}
        />
      )}

      <ToastContainer toasts={toasts}/>
    </>
  );
}

function renderCellValue(value: unknown, col: string): React.ReactNode {
  if (value === null || value === undefined) return <span style={{ color: "var(--text-muted)" }}>—</span>;
  if (typeof value === "boolean") return value ? "✓ Yes" : "✗ No";
  if (col === "status" && typeof value === "string") {
    return <span className={`badge badge-${value}`}>{value}</span>;
  }
  if (typeof value === "object") return JSON.stringify(value).substring(0, 60);
  const str = String(value);
  return str.length > 80 ? str.substring(0, 80) + "…" : str;
}

// ===== Snapshot Dialog =====
function EntityDialog({
  row,
  slug,
  columns,
  onSave,
  onClose
}: {
  row: Row | null;
  slug: string;
  columns: string[];
  onSave: (values: Row, id?: string | number) => Promise<void>;
  onClose: () => void;
}) {
  const [values, setValues] = useState<Row>(() => {
    if (!row) return {};
    const editable = { ...row };
    delete editable.id;
    return editable;
  });
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    await onSave(values, row ? rowId(row) : undefined);
    setSaving(false);
  };

  return (
    <div className="dialog-overlay" onClick={onClose}>
      <div className="dialog" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-header">
          <h3 className="dialog-title">{row ? `Edit #${rowId(row)}` : `New ${slug}`}</h3>
          <button className="btn btn-icon btn-secondary" onClick={onClose}>✕</button>
        </div>
        <form onSubmit={handleSubmit}>
          <div className="dialog-body">
            {columns.map((col) => (
              <div className="form-group" key={col}>
                <label className="form-label">{col.replace(/_/g, " ")}</label>
                {typeof values[col] === "boolean" ? (
                  <select
                    className="form-select"
                    value={String(values[col] ?? "")}
                    onChange={(e) => setValues({ ...values,
[col]: e.target.value === "true" })}
                  >
                    <option value="true">Yes</option>
                    <option value="false">No</option>
                  </select>
                ) : col === "content" || col === "bio" ? (
                  <textarea
                    className="form-textarea"
                    value={String(values[col] ?? "")}
                    onChange={(e) => setValues({ ...values,
[col]: e.target.value })}
                    rows={4}
                  />
                ) : (
                  <input
                    className="form-input"
                    type="text"
                    value={String(values[col] ?? "")}
                    onChange={(e) => setValues({ ...values,
[col]: e.target.value })}
                    placeholder={col}
                  />
                )}
              </div>
            ))}
          </div>
          <div className="dialog-footer">
            <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {saving ? <span className="spinner"/> : row ? "Save Changes" : "Create"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ===== Main App =====
const TABLES = [
  { slug: "authors",
label: "Authors",
icon: "👤" },
  { slug: "posts",
label: "Posts",
icon: "📝" },
  { slug: "tags",
label: "Tags",
icon: "🏷️" }
];

/**
 * The offline engine, made visible: what the client believes about the
 * connection, how many writes are still local, and a switch to cut the network
 * so you can watch it happen.
 */
function OfflinePanel() {
  const status = useOfflineStatus();
  const [down, setDown] = useState(isNetworkDown());

  useEffect(() => { const off = onNetworkChange(setDown); return () => { off(); }; }, []);

  const unsaved = status.pending > 0 ? `${status.pending} unsaved` : "";
  // The queue depth matters most while offline — that is the number telling
  // you what you stand to lose if you close the tab.
  const label = !status.online
    ? ["Offline", unsaved].filter(Boolean).join(" · ")
    : status.syncing
      ? "Syncing…"
      : unsaved || "Synced";

  const tone = !status.online ? "warn" : status.pending > 0 || status.syncing ? "busy" : "ok";

  return (
    <div className="offline-panel">
      <div className="sidebar-section-title">Sync</div>
      <div className={`offline-pill offline-pill-${tone}`}>
        <span className="offline-dot"/>
        {label}
      </div>
      <button className="sidebar-item" onClick={() => setNetworkDown(!down)}>
        <span className="sidebar-item-icon">{down ? "\u2191" : "\u2715"}</span>
        {down ? "Reconnect" : "Simulate offline"}
      </button>
      {status.lastError && <div className="offline-error">{status.lastError}</div>}
    </div>
  );
}

export default function App() {
  const { user, loading, signOut } = useAuth();
  const [authenticated, setAuthenticated] = useState(false);
  const [activeSlug, setActiveSlug] = useState("posts");

  useEffect(() => {
    if (user) setAuthenticated(true);
  }, [user]);

  if (loading) {
    return (
      <div className="auth-page">
        <div className="loading-center"><span className="spinner"/> Initializing…</div>
      </div>
    );
  }

  if (!authenticated) {
    return <AuthScreen onAuth={() => setAuthenticated(true)}/>;
  }

  const activeTable = TABLES.find((c) => c.slug === activeSlug)!;

  return (
    <div className="app-layout">
      {/* Sidebar */}
      <aside className="sidebar">
        <div className="sidebar-logo">
          <CorabaseLogo size={36} />
          <div>
            <h1>Corabase</h1>
            <span>SDK Demo</span>
          </div>
        </div>

        <div className="sidebar-section">
          <div className="sidebar-section-title">Tables</div>
          {TABLES.map((col) => (
            <button
              key={col.slug}
              className={`sidebar-item ${activeSlug === col.slug ? "active" : ""}`}
              onClick={() => setActiveSlug(col.slug)}
            >
              <span className="sidebar-item-icon">{col.icon}</span>
              {col.label}
            </button>
          ))}
        </div>

        <div className="sidebar-spacer"/>

        <OfflinePanel/>

        {user && (
          <div className="sidebar-user">
            <div className="sidebar-user-avatar">
              {(user.displayName || user.email || "?")[0].toUpperCase()}
            </div>
            <div className="sidebar-user-info">
              <div className="sidebar-user-name">{user.displayName || "User"}</div>
              <div className="sidebar-user-email">{user.email}</div>
            </div>
          </div>
        )}
        <button className="sidebar-item" onClick={signOut} style={{ marginTop: 8,
color: "var(--danger)" }}>
          <span className="sidebar-item-icon">↳</span>
          Sign Out
        </button>
      </aside>

      {/* Main Content */}
      <main className="main-content">
        <TableView key={activeSlug} slug={activeTable.slug} label={activeTable.label}/>
      </main>
    </div>
  );
}
