/** @jsxImportSource @oh-my-pi/pi-tui */
import type { UiEvent } from "@oh-my-pi/pi-tui";
import type { LogoutAccount } from "../../../../src/modes/view-model/overlays/logout-account-selector";
import { LogoutAccountSelector } from "../../../../src/ui/overlays/pickers/logout-account-selector";
import { type Driver, pickerSuite } from "./harness";

const noop = (): void => {};

/**
 * A step event. The old screens also listened on a `list` keypath (their
 * pre-picker tree), where a click highlighted and confirmed at once; the
 * picker tree has no such node, so those steps replay as the picker gesture
 * with the same effect (`activate`).
 */
function ev(
	event: { type: "select" | "activate"; key: string; item: string } | { type: "action"; key: string; act: string },
) {
	return (d: Driver): void => {
		if (event.key === "list" && event.type !== "action") {
			d.emit({ type: "activate", key: "picker", item: event.item });
			return;
		}
		d.emit((event.type === "action" ? { ...event, mods: [] } : event) as UiEvent);
	};
}

const acct = (id: number, label: string, extra: Partial<LogoutAccount> = {}): LogoutAccount => ({
	credentialId: id,
	provider: "anthropic",
	label,
	detail: "",
	type: "oauth",
	active: false,
	...extra,
});
const FEW = [
	acct(1, "me@example.com", { detail: "Acme org" }),
	acct(2, "work", { active: true, type: "api_key" }),
	acct(3, "ユーザー日本語"),
];
const MANY = Array.from({ length: 25 }, (_, i) =>
	acct(i + 10, `account-${i}@example.com`, { detail: i % 3 ? `org ${i}` : "", active: i === 12 }),
);

pickerSuite({
	dir: "overlays/logout-account-selector",
	mount(caseName) {
		const [provider, accounts] =
			caseName === "few" ? ["Anthropic", FEW] : caseName === "many" ? ["Very\tLong  Provider", MANY] : ["", []];
		return {
			view: () => (
				<LogoutAccountSelector
					provider={provider}
					accounts={accounts}
					onSelect={noop}
					onOpenConnection={noop}
					onCancel={noop}
				/>
			),
			steps: {
				"picker select": ev({ type: "select", key: "picker", item: "3" }),
				"picker select many": ev({ type: "select", key: "picker", item: "20" }),
				"list select": ev({ type: "select", key: "list", item: "1" }),
				"list activate": ev({ type: "activate", key: "list", item: "15" }),
				"list unknown": ev({ type: "select", key: "list", item: "999" }),
				"picker activate": ev({ type: "activate", key: "picker", item: "2" }),
				confirm: ev({ type: "action", key: "picker", act: "confirm" }),
				close: ev({ type: "action", key: "picker", act: "close" }),
				"other key": ev({ type: "select", key: "other", item: "1" }),
			},
		};
	},
});
