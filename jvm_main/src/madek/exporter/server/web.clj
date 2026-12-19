(ns madek.exporter.server.web
  (:refer-clojure :exclude [str keyword])

  (:require

   [clj-logging-config.log4j :as logging-config]
   [clojure.data.json :as json]
   [clojure.string :as string]
   [clojure.tools.logging :as logging]
   [compojure.core :refer [ANY GET PATCH POST DELETE defroutes]]
   [compojure.route :refer [not-found resources]]
   [json-roa.client.core :as roa]
   [logbug.catcher :as catcher]
   [logbug.debug :as debug :refer [I>]]
   [logbug.ring :as logbug-ring :refer [wrap-handler-with-logging]]
   [madek.exporter.api :as api]
   [madek.exporter.api-v2 :as api-v2]
   [madek.exporter.connection :as connection]
   [madek.exporter.http-redirects :as http-redirects]
   [madek.exporter.export :as export]
   [madek.exporter.export.api-v2 :as export-api-v2]
   [madek.exporter.export.compare :as export-compare]
   [madek.exporter.export.meta-data-schema :as export-meta-data-schema]
   [madek.exporter.export.meta-keys :as export-meta-keys]
   [madek.exporter.export.resolve-entity-url :as resolve-entity-url]
   [madek.exporter.export.control :as control]
   [madek.exporter.perf-log :as perf-log]
   [madek.exporter.request-log :as request-log]
   [madek.exporter.server.prefix-options :as prefix-options]
   [madek.exporter.state :as state]
   [madek.exporter.utils :as utils :refer [str keyword deep-merge presence]]
   [environ.core :refer [env]]
   [taoensso.timbre :refer [info]]
   [ring.middleware.defaults :refer [site-defaults wrap-defaults]]
   [ring.middleware.json]
   [ring.util.response :refer [response]])
  (:import
   [java.io InputStream]))

(defn- debug-endpoints-enabled?
  "Perf debug HTTP routes are opt-in (Electron :dev sets MADEK_EXPORTER_DEBUG=1)."
  []
  (= "1" (str (or (env :madek-exporter-debug) ""))))

(defn- connection-hosts
  "Hosts allowed for debug refetch (configured URL + optional suggested alias)."
  []
  (->> [(some-> @state/db :connection :url)
        (some-> @state/db :connection :suggested-url)]
       (keep presence)
       (keep (fn [u]
               (try (.getHost (java.net.URI. (str u)))
                    (catch Exception _ nil))))
       set))

(defn- allowed-refetch-url?
  "Only GETs to the connected Madek origin (or known alias host)."
  [url]
  (boolean
   (try
     (let [uri (java.net.URI. (str url))
           scheme (.getScheme uri)
           host (.getHost uri)
           path (or (.getPath uri) "")]
       (and (#{"http" "https"} scheme)
            host
            (re-find #"^/(api|api-v2)(/|$)" path)
            (some #(http-redirects/hosts-equivalent? host %)
                  (connection-hosts))))
     (catch Exception _ false))))

(def ^:private refetch-stream-limit
  "Bytes read from a data-stream refetch before the body is closed."
  (* 64 1024))

(defn- data-stream-url? [url]
  (boolean (re-find #"/data-stream(?:/|$|\\?)" (str url))))

(defn- consume-stream-prefix!
  "Read at most `limit` bytes, then close. Never buffers a whole original."
  [body limit]
  (when (instance? InputStream body)
    (try
      (let [buf (byte-array 8192)]
        (loop [left (long limit)]
          (when (pos? left)
            (let [n (.read ^InputStream body buf 0 (int (min 8192 left)))]
              (when (pos? n)
                (recur (- left n)))))))
      (catch Exception _)
      (finally
        (try (.close ^InputStream body) (catch Exception _))))))

(defn- debug-refetch
  "POST /debug/performance/refetch — re-run a Madek GET with current credentials.
  Result is recorded in the performance log like a normal export request.
  data-stream URLs are fetched as a stream and capped so originals are not
  loaded into memory."
  [request]
  (if-not (debug-endpoints-enabled?)
    {:status 404 :body "Not Found"}
    (let [body (or (:body request) {})
          url (some-> (:url body) str presence)
          method (string/upper-case (str (or (:method body) "GET")))]
      (cond
        (not (get-in @state/db [:connection :authenticated?]))
        {:status 401 :body {:error "Not connected to Madek."}}

        (not= "GET" method)
        {:status 400 :body {:error "Only GET refetch is supported."}}

        (not url)
        {:status 400 :body {:error "Missing url."}}

        (not (allowed-refetch-url? url))
        {:status 403
         :body {:error "URL must be on the connected Madek /api or /api-v2 host."}}

        :else
        (try
          (let [stream? (data-stream-url? url)
                opts (-> (state/connection-http-options)
                         (cond-> (not stream?)
                           (update :headers merge {"accept" "application/json"}))
                         (merge (if stream?
                                  {:as :stream
                                   :throw-exceptions false}
                                  {:as :text
                                   :throw-exceptions false
                                   :coerce :false})))
                resp (request-log/http-get url opts)
                status (:status resp)]
            (when stream?
              (consume-stream-prefix! (:body resp) refetch-stream-limit))
            (response {:ok true
                       :url url
                       :status status
                       :ok-status? (and (integer? status)
                                        (>= status 200)
                                        (< status 300))}))
          (catch Exception e
            (logging/warn e "debug refetch failed")
            {:status 502
             :body {:error (or (ex-message e) "Refetch failed.")}}))))))

;### download entity ##########################################################

(defn- client-error-body [e]
  (let [data (ex-data e)
        typ (:type data)
        raw (or (ex-message e) "Internal error")
        msg (cond
              (or (:cloudflare data) (= :cloudflare-blocked typ))
              http-redirects/cloudflare-blocked-message

              (re-find #"(?i)Unexpected character\s*\('<'|Just a moment|cf_chl_"
                       raw)
              http-redirects/cloudflare-blocked-message

              :else raw)]
    (logging/error e "request failed")
    (cond-> {:message msg}
      typ (assoc :type typ)
      (or (:cloudflare data) (= :cloudflare-blocked typ))
      (assoc :cloudflare true))))

(defn- coerce-target-directory! [path]
  (try
    (utils/validate-target-directory path)
    (catch clojure.lang.ExceptionInfo e
      (if (= :invalid-target-directory (:type (ex-data e)))
        (throw e)
        (throw e)))))

(defn resolve-download-url
  "Resolve speaking/custom Madek URLs to permanent UUID URLs via HTML grep."
  [request]
  (catcher/snatch
   {:return-fn (fn [e]
                 {:status (if (= :resolve-entity-url-failed (:type (ex-data e))) 422 500)
                  :body (client-error-body e)})}
   (let [resolved (resolve-entity-url/resolve-url (-> request :body :url))]
     {:status 200
      :body (-> resolved
                (update :entity-type name))})))

(defn- step1-title-via-roa [id entity-type]
  (let [entity (-> (roa/get-root (state/connection-entry-point)
                                 :default-conn-opts (state/connection-http-options)
                                 :default-middleware perf-log/middleware)
                   (roa/relation entity-type)
                   (roa/get {:id id}))]
    (-> entity
        (roa/relation :meta-data)
        (roa/get {:meta_keys (json/write-str ["madek_core:title"])})
        roa/coll-seq first (roa/get {}) roa/data :value)))

(defn- step1-title-via-api-v2 [id entity-type]
  (api-v2/fetch-title (api/entry-point :api-v2)
                      (state/connection-http-options)
                      entity-type
                      id))

(defn- step1-fetch-title
  "Fetch entity title via the selected API mode (`:api-v2` → REST, else ROA
  `/api` on `:suggested-url` when set)."
  [id entity-type]
  (case (api/current-mode)
    :api-v2 (step1-title-via-api-v2 id entity-type)
    (step1-title-via-roa id entity-type)))

(defn- reset-download-run! []
  (prefix-options/abort!)
  (perf-log/clear!)
  (request-log/clear!)
  (swap! state/db
         (fn [db]
           (-> db
               (assoc-in [:download :items] {})
               (assoc-in [:download :errors] nil)
               (assoc-in [:download :data-check] nil)
               (assoc-in [:download :download-started] false)
               (assoc-in [:download :download-finished] false)
               (assoc-in [:download :download-cancelled] false)
               (assoc-in [:download :cancel-requested] false)
               (assoc-in [:download :download-started-at] nil)
               (assoc-in [:download :download-finished-at] nil)
               (assoc-in [:download :download-seconds] nil)
               (assoc-in [:download :api-timings] {})
               (assoc-in [:download :step2-completed] false)
               (assoc-in [:download :recursive] false)
               (assoc-in [:download :skip_media_files] false)
               (assoc-in [:download :prefix_meta_key] "")
               (assoc-in [:download :prefix_dashes] false)
               (assoc-in [:download :prefix_initials] false)))))

(defn- reset-download-run-for-new-entity!
  "Drop the previous run when step 1 resolves a different entity.
  Called before the title fetch so that request is the first new log row."
  [id]
  (when-let [previous (get-in @state/db [:download :entity :uuid])]
    (when (not= (str id) (str previous))
      (reset-download-run!))))

(defn download-step1
  "Resolve entity title for the download form.

  Uses the connection's selected API mode. ROA `/api` goes through
  `:suggested-url` when an alias redirect was seen.

  Accepts UUID URLs or speaking URLs (resolved before the title fetch)."
  [request]
  (catcher/snatch
   {:return-fn (fn [e]
                 {:status (cond
                            (= :invalid-target-directory (:type (ex-data e))) 422
                            (= :resolve-entity-url-failed (:type (ex-data e))) 422
                            (= :cloudflare-blocked (:type (ex-data e))) 403
                            :else 500)
                  :body (client-error-body e)})}
   (let [body (:body request)
         resolved (resolve-entity-url/resolve-url
                   (or (:uuid-url body) (:url body)))
         id (:entity-id resolved)
         entity-type (case (name (:entity-type resolved))
                       "entry" :media-entry
                       "set" :collection
                       (throw (ex-info "Unknown entity type"
                                       {:type :resolve-entity-url-failed})))
         target-dir (coerce-target-directory! (:target-directory body))
         title (do (reset-download-run-for-new-entity! id)
                   (step1-fetch-title id entity-type))]
     (do (swap! state/db
                (fn [db dl-entity target-dir]
                  (deep-merge db
                              {:download
                               {:step1-completed true
                                :entity dl-entity
                                :target-directory target-dir}}))
                {:title title
                 :uuid id
                 :type entity-type
                 :url (:uuid-url resolved)
                 :speaking-url (or (:speaking-url body)
                                   (when (:speaking resolved) (:url resolved)))}
                target-dir)
         {:status 204}))))

(defn patch-download [request]
  (catcher/snatch
   {:return-fn (fn [e]
                 {:status (if (= :invalid-target-directory (:type (ex-data e))) 422 500)
                  :body (client-error-body e)})}
   (let [body (:body request)
         body (if (contains? body :target-directory)
                (assoc body :target-directory
                       (coerce-target-directory! (:target-directory body)))
                body)]
     (when (or (true? (:step2-completed body))
               (false? (:step1-completed body)))
       (prefix-options/abort!))
     (when (nil? (:logs body))
       (request-log/clear!))
     (swap! state/db
            (fn [db body]
              (assoc-in db [:download]
                          (deep-merge (:download db)
                                      body)))
            body))
   {:status 204}))

;##############################################################################

(defonce download-future (atom nil))

(defonce ^{:private true
           :doc "Serializes stop/start so a stale schema completion cannot replace a newer
  download future between generation check and installation."}
  download-lifecycle-lock
  control/lifecycle-lock)

(def ^:private download-stop-await-ms 5000)

(defn- download-cancelled? []
  (boolean (get-in @state/db [:download :cancel-requested])))

(defn- notify-download-ui! []
  (state/republish-full-to-all-clients!)
  (state/broadcast-download-logs!))

(defn- now-ms []
  (System/currentTimeMillis))

(defn- seconds-between [start end]
  (when (and (number? start) (number? end))
    (max 0 (quot (- end start) 1000))))

(defn- timing-owned-by?
  "True when `gen` still owns the current download (or gen is unbound)."
  [db gen]
  (or (nil? gen)
      (= gen (get-in db [:download :download-generation]))))

(defn- start-api-segment! [label gen]
  (let [now (now-ms)]
    (swap! state/db
           (fn [db]
             (if-not (timing-owned-by? db gen)
               db
               (let [timing (or (get-in db [:download :api-timings label]) {})]
                 (-> db
                     (assoc-in [:download :api-timings label :ms] (or (:ms timing) 0))
                     (assoc-in [:download :api-timings label :running] true)
                     (assoc-in [:download :api-timings label :segment-started-at] now))))))))

(defn- stop-api-segment! [label gen]
  (let [now (now-ms)]
    (swap! state/db
           (fn [db]
             (if-not (timing-owned-by? db gen)
               db
               (let [timing (or (get-in db [:download :api-timings label]) {})
                     started (:segment-started-at timing)
                     ms (or (:ms timing) 0)
                     add (if (and (:running timing) (number? started))
                           (max 0 (- now started))
                           0)
                     total (+ ms add)]
                 (-> db
                     (assoc-in [:download :api-timings label :ms] total)
                     (assoc-in [:download :api-timings label :seconds] (quot total 1000))
                     (assoc-in [:download :api-timings label :running] false)
                     (assoc-in [:download :api-timings label :segment-started-at] nil))))))))

(defn- with-api-timing [label thunk]
  (let [gen (or control/*download-generation* (control/current-generation))]
    (start-api-segment! label gen)
    (try
      (thunk)
      (finally
        (stop-api-segment! label gen)))))

(defn- finish-download-timing! []
  (let [gen (or control/*download-generation* (control/current-generation))]
    (doseq [label [:api :api-v2]]
      (when (get-in @state/db [:download :api-timings label :running])
        (stop-api-segment! label gen)))
    (let [now (now-ms)
          started (get-in @state/db [:download :download-started-at])]
      (swap! state/db
             (fn [db]
               (if-not (timing-owned-by? db gen)
                 db
                 (-> db
                     (assoc-in [:download :download-finished-at] now)
                     (assoc-in [:download :download-seconds]
                               (or (seconds-between started now) 0)))))))))

(defn- mark-download-cancelled! []
  (let [gen (or control/*download-generation* (control/current-generation))
        updated? (atom false)]
    (finish-download-timing!)
    (swap! state/db
           (fn [db]
             (if-not (timing-owned-by? db gen)
               db
               (do
                 (reset! updated? true)
                 (deep-merge db
                             {:download
                              {:download-finished true
                               :download-cancelled true
                               :cancel-requested true}})))))
    (when @updated?
      (notify-download-ui!))))

(defn- mark-download-failed! [e]
  (let [gen (or control/*download-generation* (control/current-generation))
        updated? (atom false)]
    (finish-download-timing!)
    (swap! state/db
           (fn [db]
             (if-not (timing-owned-by? db gen)
               db
               (do
                 (reset! updated? true)
                 (deep-merge db
                             {:download
                              {:download-finished true
                               :errors {:download-error (str e)}}})))))
    (when @updated?
      (notify-download-ui!))))

(defn- stop-download-work!
  "Cancel in-flight download work, await a brief shutdown, and recreate the
  HTTP pool (all under the lifecycle lock) so a restart is not starved by
  leaked connections. Returns the generation bumped under the lock; callers that mark
  the cancellation must bind it so a concurrent restart is never adopted."
  []
  (let [gen (locking download-lifecycle-lock
              (let [gen (control/bump-generation!)]
                (swap! state/db
                       (fn [db]
                         (if (timing-owned-by? db gen)
                           (assoc-in db [:download :cancel-requested] true)
                           db)))
                (export/abort-parallel-downloads!)
                (when-let [f @download-future]
                  (when-not (realized? f)
                    (future-cancel f))
                  (try
                    (deref f download-stop-await-ms ::timeout)
                    (catch Exception _))
                  (reset! download-future nil))
                ;; Inside the lock: a concurrent start must not capture the
                ;; fresh pool and then see it shut down by this older cancel.
                (utils/reset-http-conn-manager!)
                gen))]
    gen))

(defn- reset-download-progress!
  "Hard-clear progress so a restart never reuses stale items/errors.
  Bumps download-generation so the new run has a fresh token.
  Returns the new generation from the same swap (do not re-read afterward)."
  []
  (request-log/clear!)
  (export-meta-data-schema/reset-cache!)
  (export-meta-keys/reset-cache!)
  (-> (swap! state/db
             (fn [db]
               (-> db
                   (update-in [:download :download-generation] (fnil inc 0))
                   (assoc-in [:download :download-started] true)
                   (assoc-in [:download :download-finished] false)
                   (assoc-in [:download :download-cancelled] false)
                   (assoc-in [:download :cancel-requested] false)
                   (assoc-in [:download :download-started-at] (now-ms))
                   (assoc-in [:download :download-finished-at] nil)
                   (assoc-in [:download :download-seconds] nil)
                   (assoc-in [:download :api-timings] {})
                   (assoc-in [:download :errors] nil)
                   (assoc-in [:download :items] {})
                   (assoc-in [:download :data-check] nil))))
      (get-in [:download :download-generation])))

(defn begin-download-run!
  "Stop any in-flight work and reset progress as ONE lifecycle transition
  (the lock is reentrant). A cancel landing between the two steps would
  otherwise be undone by the reset, letting this older start launch anyway.
  Returns the generation of the new run."
  []
  (locking download-lifecycle-lock
    (stop-download-work!)
    (reset-download-progress!)))

(def snatch-dl-exception-params
  {:return-fn (fn [e]
                (if (download-cancelled?)
                  (mark-download-cancelled!)
                  (mark-download-failed! e)))
   :throwable Throwable})

(defn start-download-future [id runs recursive? skip-media-files? prefix-meta-key
                             http-options gen]
  (locking download-lifecycle-lock
    (when (= gen (control/current-generation))
      (let [owned (atom nil)
            still-current? (fn [] (identical? @owned @download-future))
            entity-type (-> @state/db :download :entity :type)
            f (future
                (binding [control/*download-generation* gen]
                  (catcher/snatch
                   {:return-fn (fn [e]
                                 (when (still-current?)
                                   (if (or (download-cancelled?)
                                           (= :download-cancelled (:type (ex-data e))))
                                     (mark-download-cancelled!)
                                     (mark-download-failed! e))))
                    :throwable Throwable}
                   (doseq [run runs]
                     (control/ensure-not-cancelled!)
                     (info "export-run" {:label (:label run)
                                         :transport (:transport run)
                                         :target-dir (:target-dir run)
                                         :entry-point (:entry-point run)})
                     (with-api-timing (:label run)
                       (fn []
                         (binding [api/*export-api-label* (:label run)]
                           (case (:transport run)
                             :rest
                             (let [ctx (export-api-v2/context (:entry-point run) http-options)]
                               (case entity-type
                                 :collection (export-api-v2/download-set
                                              ctx id (:target-dir run) recursive?
                                              skip-media-files? prefix-meta-key)
                                 :media-entry (export-api-v2/download-media-entry
                                               ctx id (:target-dir run) skip-media-files?
                                               prefix-meta-key)))
                             ;; :roa (default)
                             (case entity-type
                               :collection (export/download-set
                                            id (:target-dir run) recursive? skip-media-files?
                                            prefix-meta-key (:entry-point run) http-options)
                               :media-entry (export/download-media-entry
                                             id (:target-dir run) skip-media-files? prefix-meta-key
                                             (:entry-point run) http-options)))))))
                   (when (still-current?)
                     (if (download-cancelled?)
                       (mark-download-cancelled!)
                       (do
                         (finish-download-timing!)
                         (let [[previous _] (swap-vals! state/db
                                                        (fn [db]
                                                          (if (timing-owned-by? db gen)
                                                            (assoc-in db [:download :download-finished] true)
                                                            db)))]
                           (when (timing-owned-by? previous gen)
                             (notify-download-ui!)))))))))]
        (reset! owned f)
        (reset! download-future f)
        f))))

(defn- download-meta-data-schema-for-run! [run http-options]
  (case (:transport run)
    :rest (export-api-v2/download-meta-data-schema
           (:entry-point run) http-options (:target-dir run))
    (export/download-meta-data-schema (:target-dir run))))

(defn download [request]
  (let [;; Captured after reset below; return-fn rebinds it so a late schema
        ;; failure cannot adopt a newer export's generation.
        gen* (atom nil)]
    (catcher/snatch
     {:return-fn (fn [e]
                   (binding [control/*download-generation* (or @gen*
                                                              control/*download-generation*)]
                     (mark-download-failed! e))
                   {:status 500 :body (client-error-body e)})
      :throwable Throwable}
     (let [;; Generation from the reset swap itself — never re-read afterward,
           ;; or a concurrent restart makes this request adopt the newer token.
           gen (let [g (begin-download-run!)]
                 (reset! gen* g)
                 g)
           id (-> @state/db :download :entity :uuid)
           target-dir (-> @state/db :download :target-directory)
           recursive? (-> @state/db :download :recursive not not)
           skip-media-files? (-> @state/db :download :skip_media_files not not)
           download-meta-data-schema? true
           prefix-meta-key (-> @state/db :download :prefix_meta_key presence)
           base-url (-> @state/db :connection :url)
           api-mode (api/current-mode)
           runs (api/export-runs base-url target-dir api-mode)
           http-options (state/connection-http-options)]
       (info "download" {:api-mode api-mode
                         :suggested-url (get-in @state/db [:connection :suggested-url])
                         :runs (mapv #(select-keys % [:label :transport :target-dir :entry-point])
                                     runs)})
       (binding [control/*download-generation* gen]
         (when download-meta-data-schema?
           (doseq [run runs]
             (with-api-timing (:label run)
               (fn []
                 (download-meta-data-schema-for-run! run http-options)))))
         (start-download-future id runs recursive? skip-media-files? prefix-meta-key
                                http-options gen)))
     {:status 202})))

(defn cancel-download [_]
  (let [gen (stop-download-work!)]
    (binding [control/*download-generation* gen]
      (mark-download-cancelled!)))
  {:status 204})

(defn compare-download-data [_]
  (catcher/snatch
   {:return-fn (fn [e] {:status 500 :body (client-error-body e)})
    :throwable Throwable}
   (let [mode (api/current-mode)]
     (if-not (= :both mode)
       {:status 422
        :body {:message "Data check is only available when API mode is “both”."
               :api-mode mode}}
       (let [result (export-compare/compare-current-download!)]
         {:status (if (:ok result) 200 422)
          :body result})))))

(defn patch-download-item [request]
  (logging/debug 'patch-download-item {:request request})
  (let [item-id (-> request :route-params :id)
        patch-params (-> request :body)]
    (swap! state/db
           (fn [db item-id patch-params]
             (let [item-params (or (-> db :download :items (get item-id)) {})]
               (assoc-in db [:download :items item-id]
                         (deep-merge item-params
                                     patch-params))))
           item-id patch-params))
  {:status 204})

(defn delete-download [_]
  (swap! state/db
         (fn [db]
           (-> db
               (dissoc :download)
               (assoc :download {:target-directory state/default-download-directory
                                 :state :step1}))))
  {:status 204})

;##############################################################################

(defn patch-download-parameters [request]
  (logging/debug 'patch-download-parameters {:path (:uri request)})
  (swap! state/db
         (fn [db params]
           (deep-merge db
                       {:download-parameters params}))
         (:body request))
  {:status 204})

;##############################################################################

(defn open [request]
  (let [uri (-> request :body :uri)
        target (get-in @state/db [:download :target-directory])]
    (if (utils/safe-uri-to-open? uri target)
      (do (utils/os-browse uri)
          {:status 201})
      {:status 422
       :body {:message "URI scheme not allowed."}})))

;##############################################################################

(defn shutdown [_]
  (future
    (Thread/sleep 3000)
    (System/exit 0))
  {:status 202 :body {:message "Shutting down."}})

(defroutes routes

  (DELETE "/download" _ #'delete-download)

  (POST "/connect" _ #'connection/connect-to-madek-server)
  (POST "/connect/api-mode" _ #'connection/patch-api-mode)
  (PATCH "/connect/api-mode" _ #'connection/patch-api-mode)
  (DELETE "/connect" _ #'connection/disconnect)

  (POST "/open" _ #'open)

  (PATCH "/download" _ #'patch-download)

  (PATCH "/download/items/:id" _ #'patch-download-item)

  (PATCH "/download-parameters" _ #'patch-download-parameters)

  (POST "/download" _ #'download)

  (POST "/download/cancel" _ #'cancel-download)

  (POST "/download/compare" _ #'compare-download-data)

  (POST "/download/step1" _ #'download-step1)

  (POST "/download/resolve-url" _ #'resolve-download-url)

  (GET "/download/prefix-options" _ #'prefix-options/handler)

  (GET "/debug/performance" _
       (if (debug-endpoints-enabled?)
         (response {:entries (perf-log/entries)})
         {:status 404 :body "Not Found"}))

  (POST "/debug/performance/refetch" _ #'debug-refetch)

  (DELETE "/debug/performance" _
          (if (debug-endpoints-enabled?)
            (do (perf-log/clear!) {:status 204})
            {:status 404 :body "Not Found"}))

  (ANY "/shutdown" _ #'shutdown)

  (resources "/")

  (not-found "Not Found"))

(def app
  (I> wrap-handler-with-logging
      routes
      state/wrap
      ring.middleware.json/wrap-json-response
      (wrap-defaults (assoc-in site-defaults [:security :anti-forgery] false))
      (ring.middleware.json/wrap-json-body {:keywords? true})
      ring.middleware.keyword-params/wrap-keyword-params
      ring.middleware.params/wrap-params
      perf-log/wrap-ring))

;### Debug ####################################################################
;(logging-config/set-logger! :level :debug)
;(logging-config/set-logger! :level :info)
;(debug/debug-ns 'ring.middleware.resource)
;(debug/debug-ns *ns*)
