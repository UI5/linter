import defaultAvaConfig from "./ava.config.js";

export default {
	...defaultAvaConfig,
	files: ["test/e2e/**/*.ts"],
	timeout: "60s", // Increased timeout for slower CI environments
};
