import { render } from "preact";
import { App } from "./App";
import { installCommandTap, installMessageTap, silenceUpstreamResize } from "./bridge";
import { initStore } from "./store";
import "./styles.css";

// This script runs after the upstream bridge script, so its globals exist.
installMessageTap();
installCommandTap();
silenceUpstreamResize();

const root = document.getElementById("bp-root");
if (root) {
	render(<App />, root);
	void initStore();
}
