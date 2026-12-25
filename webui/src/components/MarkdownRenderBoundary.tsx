import { Component, Suspense, type ReactNode } from "react";

interface BoundaryProps {
  resetKey: string | boolean;
  language?: string;
  onError?: (error: Error) => void;
  fallback: ReactNode;
  pending?: ReactNode;
  children: ReactNode;
}

// A phase/source change should retry a failure, never remount a healthy tree.
export class MarkdownRenderBoundary extends Component<BoundaryProps, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: Error) { this.props.onError?.(error); }

  componentDidUpdate(previous: BoundaryProps) {
    if (this.state.failed && (previous.resetKey !== this.props.resetKey || previous.language !== this.props.language)) {
      this.setState({ failed: false });
    }
  }

  render() {
    const { fallback, pending = fallback, children } = this.props;
    return this.state.failed ? fallback : <Suspense fallback={pending}>{children}</Suspense>;
  }
}
