(ns madek.exporter.export.resolve-entity-url
  "Resolve Madek speaking/custom URLs to permanent UUID URLs by fetching the
  HTML page and grepping the entity uuid from embedded React props."
  (:require
   [clojure.string :as string]
   [madek.exporter.request-log :as request-log]
   [madek.exporter.state :as state]
   [madek.exporter.utils :as utils :refer [presence]])
  (:import
   [java.net URI]))

(def ^:private uuid-re
  #"[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")

(def ^:private path-entity-re
  #"^/(sets|entries)/([^/]+)$")

(defn- normalize-base [url]
  (string/replace (str url) #"/+$" ""))

(defn- connection-matches-url?
  "Host/scheme/port of `url` must match the active Madek connection."
  [url]
  (let [conn-url (some-> @state/db :connection :url presence)
        uri (URI. (str url))
        conn (when conn-url (URI. (str conn-url)))]
    (boolean
     (and conn
          (= (.getScheme uri) (.getScheme conn))
          (= (.getHost uri) (.getHost conn))
          (= (.getPort uri) (.getPort conn))))))

(defn- entity-type-from-segment [seg]
  (case seg
    "sets" :set
    "entries" :entry
    nil))

(defn- react-type-name [entity-type]
  (case entity-type
    :set "Collection"
    :entry "MediaEntry"
    nil))

(defn- unescape-html-quotes [html]
  (-> (str html)
      (string/replace "&quot;" "\"")
      (string/replace "&#34;" "\"")
      (string/replace "&#x22;" "\"")))

(defn extract-entity-uuid-from-html
  "Grep the page entity UUID from Madek HTML (CollectionShow / MediaEntryShow
  React props). Uses the first `\"type\":\"Collection|MediaEntry\",\"uuid\":…`
  occurrence — that is the opened resource, not a child thumbnail."
  [html entity-type]
  (when-let [type-name (react-type-name entity-type)]
    (let [normalized (unescape-html-quotes html)
          pattern (re-pattern
                   (str "\"type\":\"" type-name
                        "\",\"uuid\":\"(" (.pattern uuid-re) ")\""))]
      (second (re-find pattern normalized)))))

(defn- fetch-html [url]
  (let [opts (-> (state/connection-http-options)
                 (assoc :as :text
                        :throw-exceptions false
                        :headers (merge {"accept" "text/html"}
                                        (get (state/connection-http-options)
                                             :headers))))
        response (request-log/http-get url opts)
        status (:status response)
        body (:body response)]
    (when-not (and (integer? status) (<= 200 status 299) (string? body))
      (throw (ex-info (str "Could not fetch entity page (HTTP "
                           (or status "?") ")")
                      {:type :resolve-entity-url-failed
                       :status status})))
    body))

(defn- build-uuid-url [base-url entity-segment uuid]
  (str (normalize-base base-url) "/" entity-segment "/" uuid))

(defn parse-entity-path
  "Return {:entity-type :set|:entry :entity-id uuid-or-slug :uuid? bool
           :entity-segment \"sets\"|\"entries\"} or nil."
  [url]
  (try
    (let [uri (URI. (str url))
          path (.getPath uri)
          m (re-matches path-entity-re path)]
      (when m
        (let [seg (nth m 1)
              id (nth m 2)
              entity-type (entity-type-from-segment seg)
              uuid? (boolean (re-matches uuid-re id))]
          (when entity-type
            {:entity-type entity-type
             :entity-id id
             :uuid? uuid?
             :entity-segment seg
             :scheme (.getScheme uri)
             :host (.getHost uri)
             :port (.getPort uri)
             :base (str (.getScheme uri) "://" (.getHost uri)
                        (let [p (.getPort uri)]
                          (when (and p (pos? p)) (str ":" p))))}))))
    (catch Exception _ nil)))

(defn resolve-url
  "Resolve a Madek set/entry URL to its permanent UUID form.

  - UUID URLs are returned as-is.
  - Speaking URLs are resolved by GET + HTML grep of the page entity uuid."
  [url]
  (let [url (some-> url str string/trim presence)]
    (when-not url
      (throw (ex-info "URL is required" {:type :resolve-entity-url-failed})))
    (when-not (connection-matches-url? url)
      (throw (ex-info "URL host must match the active connection"
                      {:type :resolve-entity-url-failed})))
    (let [{:keys [entity-type entity-id uuid? entity-segment base] :as parsed}
          (parse-entity-path url)]
      (when-not parsed
        (throw (ex-info "URL path must be /sets/… or /entries/…"
                        {:type :resolve-entity-url-failed})))
      (if uuid?
        {:url url
         :uuid-url url
         :entity-id entity-id
         :entity-type entity-type
         :speaking false}
        (let [html (fetch-html url)
              uuid (extract-entity-uuid-from-html html entity-type)]
          (when-not uuid
            (throw (ex-info
                    "Could not find entity UUID in the HTML response"
                    {:type :resolve-entity-url-failed})))
          (let [uuid-url (build-uuid-url base entity-segment uuid)]
            {:url url
             :uuid-url uuid-url
             :entity-id uuid
             :entity-type entity-type
             :speaking true}))))))
