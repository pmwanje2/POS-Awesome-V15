<template>
	<div v-if="visible" ref="banner" class="connection-banner" role="alert" data-test="connection-banner">
		<v-icon size="28" aria-hidden="true">mdi-wifi-off</v-icon>
		<strong class="connection-banner__word">{{ __("OFFLINE") }}</strong>
		<span>{{ sentence }}</span>
		<strong v-if="waiting">{{ waiting }}</strong>
	</div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";

defineOptions({
	name: "ConnectionBanner",
});

const props = defineProps<{
	networkOnline?: boolean;
	serverOnline?: boolean;
	serverConnecting?: boolean;
	manualOffline?: boolean;
	pendingInvoices?: number;
}>();

const HEIGHT_PROPERTY = "--connection-banner-height";

// @ts-ignore
const __ = (window as any).__ || ((text: string) => text);

// The till counts as offline until its first check has finished.
const checkedOnce = ref(false);
watch(
	() => props.serverConnecting,
	(connecting) => {
		if (!connecting) checkedOnce.value = true;
	},
	{ immediate: true },
);

const visible = computed(
	() => props.manualOffline || !props.networkOnline || (!props.serverOnline && checkedOnce.value),
);

const sentence = computed(() =>
	props.pendingInvoices
		? __("Sales are being kept on this device and have not been sent.")
		: __("New sales will be kept on this device and not sent."),
);

const waiting = computed(() => {
	if (!props.pendingInvoices) return "";
	return props.pendingInvoices === 1
		? __("1 sale waiting")
		: __("{0} sales waiting", [props.pendingInvoices]);
});

// Layouts with a fixed height subtract this, so that their actions stay on the screen.
const banner = ref<HTMLElement | null>(null);
let resizeObserver: ResizeObserver | null = null;

function publishHeight() {
	const root = document.documentElement.style;
	if (banner.value) root.setProperty(HEIGHT_PROPERTY, `${banner.value.offsetHeight}px`);
	else root.removeProperty(HEIGHT_PROPERTY);
}

watch(
	banner,
	(element) => {
		resizeObserver?.disconnect();
		resizeObserver = null;
		if (element && typeof ResizeObserver !== "undefined") {
			resizeObserver = new ResizeObserver(publishHeight);
			resizeObserver.observe(element);
		}
		publishHeight();
	},
	{ flush: "post" },
);

onBeforeUnmount(() => {
	resizeObserver?.disconnect();
	document.documentElement.style.removeProperty(HEIGHT_PROPERTY);
});
</script>

<style scoped>
.connection-banner {
	flex: 0 0 auto;
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: center;
	gap: 2px 14px;
	padding: 8px 16px;
	background: #b71c1c;
	color: #ffffff;
	font-size: 1.05rem;
	line-height: 1.3;
	text-align: center;
}

.connection-banner__word {
	font-size: 1.75rem;
	font-weight: 800;
	letter-spacing: 0.06em;
	line-height: 1.1;
}
</style>
