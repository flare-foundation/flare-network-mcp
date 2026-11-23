{{- define "flare-network-mcp.selectorLabels" -}}
app.kubernetes.io/name: {{ .Release.Name }}
{{- end }}
