import { useCallback } from "react";
import { Disclosure } from "../../../components/Disclosure";
import { PageHeader } from "../../../components/PageHeader";
import {
  CONTROL_NODE_BROKER_PRESET,
  mqttConnectionLibrary,
  PRESET_LABELS,
  type MqttConnectionPresetKey,
} from "./connectionLibrary";
import { useConnectionStore } from "./connectionStore";
import { ReferenceGeofenceMap } from "./ReferenceGeofenceMap";

const PRESET_ORDER: (MqttConnectionPresetKey | "")[] = ["control_node_broker", "waraps_tls_broker", ""];

/** What each setting of the page does: its tooltip, and the description of its field. */
const TIPS = {
  broker:
    "The MQTT broker a real vessel's agent is on. The control node's own broker needs no address: a simulation job already knows it. Another broker is named by the address below.",
  user: "The user name on the broker; with no user and no password the job connects without credentials.",
  password: "The password of that user on the broker.",
  host: "The broker's host name or address as the containers of a simulation on the worker node dial it, which may differ from how this browser reaches it.",
  port: "The broker's port: usually 1883 for plain MQTT and 8883 for MQTT over TLS.",
  tls: "Connect to the broker over TLS. The broker's certificate must then be signed by an authority the worker node trusts, unless Allow certificates is on.",
  allowCertificates: "With TLS: take the broker's certificate without verifying it, for a broker with a self-signed certificate. Off, the certificate is verified.",
} as const;

/**
 * The Connections page: the settings of a simulation that reaches outside the cluster. The MQTT
 * broker is where a real vessel's agent is found, and the reference area is where the scenario's
 * local frame lies on the map. Nothing connects from here: a simulation is a job on a worker
 * node, and an attended job with a real vessel takes the broker with it.
 */
export function MqttBrokerPanel() {
  const form = useConnectionStore();
  const { selectedPreset, geofence, setSelectedPreset, applyConnection, setGeofence } = form;
  const usesControlNode = selectedPreset === CONTROL_NODE_BROKER_PRESET;

  const choosePreset = useCallback(
    (preset: MqttConnectionPresetKey | "") => {
      setSelectedPreset(preset);
      if (preset !== "" && preset !== CONTROL_NODE_BROKER_PRESET) {
        applyConnection(mqttConnectionLibrary[preset]);
      }
    },
    [applyConnection, setSelectedPreset]
  );

  const target = `${form.agentBroker || "no broker"}:${form.port}${form.tlsConnection ? ", TLS" : ""}`;

  return (
    <div className="mqtt-broker-layout">
      <PageHeader
        title="Connections"
        description="The MQTT broker a real vessel's agent is on, and where the scenario lies on the map. A simulation job on a worker node uses them; nothing connects from this page."
      />

      <section className="panel mqtt-broker-panel">
        <label className="field" title={TIPS.broker}>
          <span className="has-tip">Broker</span>
          <select value={selectedPreset} aria-description={TIPS.broker} onChange={(e) => choosePreset(e.target.value as MqttConnectionPresetKey | "")}>
            {PRESET_ORDER.map((preset) => (
              <option key={preset || "other"} value={preset}>
                {PRESET_LABELS[preset]}
              </option>
            ))}
          </select>
        </label>
        {usesControlNode ? (
          <p className="meta">The control node's own broker: plain MQTT on the cluster's VPN. The agent of a real vessel must reach the control node over the VPN to take part.</p>
        ) : (
          <p className="meta">
            {target}. A simulation with a real vessel runs its vessels on this broker; the worker node that runs it must reach the broker.
          </p>
        )}
      </section>

      {!usesControlNode && (
        <Disclosure id="mqtt-broker:details" title="Broker address" hint="User, host, port, TLS" defaultOpen={selectedPreset === ""} headingLevel={3}>
          <BrokerAddressFields />
        </Disclosure>
      )}

      <Disclosure
        id="mqtt-broker:geofence"
        title="Reference area (geofence)"
        hint={`${geofence.latitude.toFixed(4)}, ${geofence.longitude.toFixed(4)}, ${Math.round(geofence.radius_meters)} m`}
        headingLevel={3}
      >
        <p className="meta">Where the scenario's local frame lies on the map: vessels and agents report positions in WGS84.</p>
        <ReferenceGeofenceMap embedded geofence={geofence} onGeofenceChange={setGeofence} />
      </Disclosure>
    </div>
  );
}

function BrokerAddressFields() {
  const form = useConnectionStore();
  const markCustom = () => form.setSelectedPreset("");
  return (
    <div className="mqtt-broker-panel">
      <label className="field" title={TIPS.user}>
        <span className="has-tip">User</span>
        <input value={form.user} aria-description={TIPS.user} onChange={(e) => form.setUser(e.target.value)} placeholder="username" />
      </label>
      <label className="field" title={TIPS.password}>
        <span className="has-tip">Password</span>
        <input type="password" aria-description={TIPS.password} value={form.password} onChange={(e) => form.setPassword(e.target.value)} placeholder="password" />
      </label>
      <label className="field" title={TIPS.host}>
        <span className="has-tip">Broker host (as the worker node's containers dial it)</span>
        <input
          value={form.agentBroker}
          aria-description={TIPS.host}
          onChange={(e) => {
            markCustom();
            form.setAgentBroker(e.target.value);
          }}
          placeholder="broker.example.org"
        />
      </label>
      <label className="field" title={TIPS.port}>
        <span className="has-tip">Port</span>
        <input
          type="number"
          value={form.port}
          aria-description={TIPS.port}
          onChange={(e) => {
            markCustom();
            form.setPort(Number(e.target.value));
          }}
          min={1}
          max={65535}
        />
      </label>
      <div className="mqtt-broker-options">
        <label className="check" title={TIPS.tls}>
          <input type="checkbox" checked={form.tlsConnection} aria-description={TIPS.tls} onChange={(e) => form.setTlsConnection(e.target.checked)} />
          <span className="has-tip">TLS connection</span>
        </label>
        <label className="check" title={TIPS.allowCertificates}>
          <input type="checkbox" checked={form.allowCertificates} aria-description={TIPS.allowCertificates} onChange={(e) => form.setAllowCertificates(e.target.checked)} />
          <span className="has-tip">Allow certificates</span>
        </label>
      </div>
    </div>
  );
}
