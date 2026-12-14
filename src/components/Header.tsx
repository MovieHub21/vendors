import { useState } from "react";
import { Link, NavLink, useNavigate } from "react-router-dom";
import { ArrowRight, ArrowUpRight, Menu, X } from "lucide-react";
import { useAuth } from "../auth/useAuth";
import { signOut } from "../services/auth";
import { ThemeToggle } from "./ThemeToggle";

export function Header() {
  const [open, setOpen] = useState(false);
  const signedIn = useAuth().status === "signedIn";
  const navigate = useNavigate();
  const close = () => setOpen(false);
  const logout = async () => {
    close();
    await signOut();
    navigate("/", { replace: true });
  };
  return (
    <header className="site-header">
      <div className="nav-wrap container">
        <Link to="/" className="brand" onClick={close}>
          <img src="/logo-icon.png" alt="Sellsharp" className="brand-logo-img" />
        </Link>
        <nav className={`nav-links ${open ? "nav-open" : ""}`}>
          <NavLink to="/features" onClick={close}>
            How it works
          </NavLink>
          <NavLink to="/pricing" onClick={close}>
            Pricing
          </NavLink>
          <NavLink to="/faq" onClick={close}>
            FAQs
          </NavLink>

          <NavLink to="/stores" onClick={close}>
            Stores
          </NavLink>

          <NavLink to="/contact" onClick={close}>
            Contact
          </NavLink>
          <div className="mobile-nav-actions">
            {signedIn ? (
              <>
                <Link className="btn btn-primary" to="/dashboard" onClick={close}>
                  Go to dashboard <ArrowRight size={16} />
                </Link>
                <button className="btn btn-quiet" type="button" onClick={() => void logout()}>Log out</button>
              </>
            ) : (
              <>
                <Link className="btn btn-quiet" to="/login" onClick={close}>
                  Log in
                </Link>
                <Link className="btn btn-primary" to="/signup" onClick={close}>
                  Create your store <ArrowRight size={16} />
                </Link>
              </>
            )}
          </div>
        </nav>
        <div className="nav-actions">
          {signedIn ? (
            <>
              <Link className="btn btn-primary nav-cta" to="/dashboard">
                Dashboard <ArrowUpRight size={16} />
              </Link>
              <button className="login-link nav-logout" type="button" onClick={() => void logout()}>Log out</button>
            </>
          ) : (
            <>
              <Link className="login-link" to="/login">
                Log in
              </Link>
              <Link className="btn btn-primary nav-cta" to="/signup">
                Get started <ArrowUpRight size={16} />
              </Link>
            </>
          )}
        </div>
        <ThemeToggle />
        <button className="menu-toggle" onClick={() => setOpen(!open)} aria-label="Toggle navigation">
          {open ? <X /> : <Menu />}
        </button>
      </div>
    </header>
  );
}
