sap.ui.define([
	"sap/ui/core/Renderer",
	"./15ControlBaseRenderer"
], (Renderer, BaseRenderer) => {
	"use strict";

	// Renderer created via Renderer.extend without apiVersion: must be reported
	const ButtonRenderer = Renderer.extend(BaseRenderer);
	ButtonRenderer.render = (oRm, oControl) => {
		BaseRenderer.render(oRm, oControl);
	};
	return ButtonRenderer;
});
