import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";

export async function simplePayload<T, TApi extends Api = Api>(
	model: Model<TApi>,
	context: Context,
	options: SimpleStreamOptions,
): Promise<T> {
	const controller = new AbortController();
	let captured: T | undefined;
	await streamSimple(model, context, {
		apiKey: "test-key",
		...options,
		signal: controller.signal,
		onPayload: payload => {
			captured = payload as T;
			controller.abort();
		},
	}).result();
	if (captured === undefined) throw new Error("streamSimple did not build a payload");
	return captured;
}
