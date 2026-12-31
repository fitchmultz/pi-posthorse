type Order = "serialized" | "structural";

function isJsonNull(value: unknown): boolean {
	return value === null || (typeof value === "number" && !Number.isFinite(value));
}

function isJsonArrayNull(value: unknown): boolean {
	return (
		value === undefined ||
		isJsonNull(value) ||
		typeof value === "function" ||
		typeof value === "symbol"
	);
}

function isOmittedObjectProp(value: unknown): boolean {
	return value === undefined || typeof value === "function" || typeof value === "symbol";
}

function isPlainJsonObject(value: object, order: Order): value is Record<string, unknown> {
	const proto: unknown = Object.getPrototypeOf(value);
	return (
		(proto === Object.prototype || proto === null) &&
		(order === "structural" || !("toJSON" in value))
	);
}

function fastJsonArrayEqual(
	left: readonly unknown[],
	right: readonly unknown[],
	order: Order,
): boolean {
	if (left.length !== right.length) {
		return false;
	}
	for (let index = 0; index < left.length; index++) {
		const a = left[index];
		const b = right[index];
		if (a === b) {
			continue;
		}
		if (isJsonArrayNull(a) || isJsonArrayNull(b)) {
			if (!isJsonArrayNull(a) || !isJsonArrayNull(b)) {
				return false;
			}
			continue;
		}
		if (!fastJsonEqual(a, b, order)) {
			return false;
		}
	}
	return true;
}

function definedObjectKeys(record: Readonly<Record<string, unknown>>): string[] {
	const keys: string[] = [];
	for (const key of Object.keys(record)) {
		if (!isOmittedObjectProp(record[key])) {
			keys.push(key);
		}
	}
	return keys;
}

function fastJsonObjectEqual(
	left: Readonly<Record<string, unknown>>,
	right: Readonly<Record<string, unknown>>,
	order: Order,
): boolean {
	const leftKeys = definedObjectKeys(left);
	const rightKeys = definedObjectKeys(right);
	if (leftKeys.length !== rightKeys.length) {
		return false;
	}
	for (let index = 0; index < leftKeys.length; index++) {
		const key = leftKeys[index];
		if (
			key === undefined ||
			(order === "structural" ? !Object.hasOwn(right, key) : key !== rightKeys[index])
		) {
			return false;
		}
		if (!fastJsonEqual(left[key], right[key], order)) {
			return false;
		}
	}
	return true;
}

function isNonJsonPrimitive(value: unknown): boolean {
	return typeof value === "function" || typeof value === "symbol" || typeof value === "bigint";
}

function fastJsonCompositeEqual(left: object, right: object, order: Order): boolean {
	if (Array.isArray(left) && Array.isArray(right)) {
		return fastJsonArrayEqual(left, right, order);
	}
	if (isPlainJsonObject(left, order) && isPlainJsonObject(right, order)) {
		return fastJsonObjectEqual(left, right, order);
	}
	return order === "serialized" && JSON.stringify(left) === JSON.stringify(right);
}

function isNonNullObject(value: unknown): value is object {
	return typeof value === "object" && value !== null;
}

/** Serialized order preserves retained-tail identity. Structural order compares
 * persisted JSON objects by key and never serializes their contents. */
export function fastJsonEqual(left: unknown, right: unknown, order: Order = "serialized"): boolean {
	if (left === right) {
		return true;
	}
	if (isJsonNull(left) || isJsonNull(right)) {
		return isJsonNull(left) && isJsonNull(right);
	}
	if (!isNonNullObject(left) || !isNonNullObject(right)) {
		return (
			order === "serialized" &&
			(isNonJsonPrimitive(left) || isNonJsonPrimitive(right)) &&
			JSON.stringify(left) === JSON.stringify(right)
		);
	}
	return fastJsonCompositeEqual(left, right, order);
}
