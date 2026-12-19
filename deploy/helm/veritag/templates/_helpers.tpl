{{/*
Expand the name of the chart.
*/}}
{{- define "veritag.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
*/}}
{{- define "veritag.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "veritag.labels" -}}
helm.sh/chart: {{ include "veritag.name" . }}-{{ .Chart.Version | replace "+" "_" }}
{{ include "veritag.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Selector labels
*/}}
{{- define "veritag.selectorLabels" -}}
app.kubernetes.io/name: {{ include "veritag.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
Resolved ExternalSecret target secret name
*/}}
{{- define "veritag.externalSecretName" -}}
{{- if .Values.externalSecrets.targetSecretName }}
{{- .Values.externalSecrets.targetSecretName }}
{{- else }}
{{- printf "%s-secrets" (include "veritag.fullname" .) }}
{{- end }}
{{- end }}
