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

(def ^:private max-redirects 5)

;;; ZHdK Madek is published under two hostnames; Apache 307s the short alias
;;; to the canonical Cloudflare host. Treat them as the same site for the
;;; connection check so pasted speaking URLs still match.
(def ^:private equivalent-hosts
  #{#{"medienarchiv.zhdk.ch" "zhdk.medienarchiv.ch"}})

(defn- normalize-base [url]
  (string/replace (str url) #"/+$" ""))

(defn- hosts-equivalent? [a b]
  (boolean
   (and a b
        (or (= a b)
            (some (fn [group] (and (contains? group a) (contains? group b)))
                  equivalent-hosts)))))

(defn- connection-matches-url?
  "Host/scheme/port of `url` must match the active Madek connection
  (known ZHdK host aliases count as equal)."
  [url]
  (let [conn-url (some-> @state/db :connection :url presence)
        uri (URI. (str url))
        conn (when conn-url (URI. (str conn-url)))]
    (boolean
     (and conn
          (= (.getScheme uri) (.getScheme conn))
          (hosts-equivalent? (.getHost uri) (.getHost conn))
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
  React props). Prefers `\"type\":\"Collection|MediaEntry\",\"uuid\":…` (opened
  resource before child thumbnails). Also accepts reversed key order / spaces."
  [html entity-type]
  (when-let [type-name (react-type-name entity-type)]
    (let [normalized (unescape-html-quotes html)
          uuid-s (.pattern uuid-re)
          patterns [(re-pattern
                     (str "\"type\"\\s*:\\s*\"" type-name
                          "\"\\s*,\\s*\"uuid\"\\s*:\\s*\"(" uuid-s ")\""))
                    (re-pattern
                     (str "\"uuid\"\\s*:\\s*\"(" uuid-s
                          ")\"\\s*,\\s*\"type\"\\s*:\\s*\"" type-name "\""))]]
      (some (fn [pattern] (second (re-find pattern normalized))) patterns))))

(defn- header-value [headers name]
  (when (map? headers)
    (or (get headers name)
        (get headers (string/lower-case name))
        (some (fn [[k v]]
                (when (and (string? k)
                           (= (string/lower-case k) (string/lower-case name)))
                  v))
              headers))))

(defn- cloudflare-blocked-response?
  "True for Cloudflare bot/block pages (403 or challenge HTML)."
  [status headers body]
  (boolean
   (or (and (= 403 status)
            (when-let [server (some-> (header-value headers "Server") str)]
              (re-find #"(?i)cloudflare" server)))
       (and (string? body)
            (re-find #"(?i)attention required!\s*\|\s*cloudflare|just a moment|cf_chl_|challenge-platform|cdn-cgi/challenge"
                     body)))))

(defn- absolute-location [request-url location]
  (let [loc (str location)]
    (if (re-find #"^https?://" loc)
      loc
      (str (.resolve (URI. (str request-url)) loc)))))

(defn- redirect-status? [status]
  (contains? #{301 302 303 307 308} status))

(defn- fetch-html
  "GET HTML. Follows redirects manually so Authorization / User-Agent are
  re-sent on cross-host hops (clj-http strips auth when auto-following to
  another host — e.g. medienarchiv.zhdk.ch → zhdk.medienarchiv.ch)."
  [url]
  (let [base-opts (-> (state/connection-http-options)
                      (assoc :as :text
                             :throw-exceptions false
                             :follow-redirects false)
                      (update :headers
                              merge
                              {"accept" "text/html"}
                              (get (state/connection-http-options) :headers)))]
    (loop [url url
           hops 0]
      (when (> hops max-redirects)
        (throw (ex-info "Too many redirects while fetching entity page"
                        {:type :resolve-entity-url-failed})))
      (let [response (request-log/http-get url base-opts)
            status (:status response)
            headers (:headers response)
            body (:body response)
            location (some-> (header-value headers "Location") str presence)]
        (cond
          (and (redirect-status? status) location)
          (recur (absolute-location url location) (inc hops))

          (cloudflare-blocked-response? status headers body)
          (throw (ex-info "Requests are blocked, try using a VPN"
                          {:type :resolve-entity-url-failed
                           :status status
                           :cloudflare true}))

          (not (and (integer? status) (<= 200 status 299) (string? body)))
          (throw (ex-info (str "Could not fetch entity page (HTTP "
                               (or status "?") ")")
                          {:type :resolve-entity-url-failed
                           :status status}))

          :else
          body)))))

(defn- connection-base-url []
  (some-> @state/db :connection :url presence normalize-base))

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
  - Speaking URLs are resolved by GET (following redirects with auth) + HTML
    grep of the page entity uuid."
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
          (let [uuid-base (or (connection-base-url) base)
                uuid-url (build-uuid-url uuid-base entity-segment uuid)]
            {:url url
             :uuid-url uuid-url
             :entity-id uuid
             :entity-type entity-type
             :speaking true}))))))
