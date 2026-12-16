(ns madek.exporter.http-auth-test
  (:require
   [clj-http.client]
   [clojure.string :as string]
   [clojure.test :refer [deftest is testing]]
   [madek.exporter.http-redirects :as http-redirects]
   [madek.exporter.perf-log :as perf-log]
   [madek.exporter.server.http-server :as http-server]
   [madek.exporter.state :as state]
   [madek.exporter.utils :as utils]))

(defn- handler [_]
  {:status 200 :body "ok"})

(deftest options-to-http-options-sets-versioned-user-agent
  (let [token-opts (utils/options-to-http-options {:api-token "t"})
        basic-opts (utils/options-to-http-options {:login "u" :password "p"})
        ua (get-in token-opts [:headers "user-agent"])]
    (is (re-matches #"MadekExporter/[0-9A-Za-z.+-]+ \(compatible; ZHdK; desktop\)" ua))
    (is (not= "MadekExporter/unknown (compatible; ZHdK; desktop)" ua))
    (is (= "token t" (get-in token-opts [:headers "authorization"])))
    (is (= ua (get-in basic-opts [:headers "user-agent"])))
    (is (= ua (utils/http-user-agent)))))

(deftest wrap-redirects-keep-auth-resends-authorization
  "medienarchiv.zhdk.ch /api → 307 → zhdk.medienarchiv.ch must keep the token."
  (let [calls (atom [])
        client (fn [req]
                 (swap! calls conj (select-keys req [:url :headers :request-method
                                                     :redirect-strategy]))
                 (cond
                   (= (:url req) "https://alias.example/api/")
                   {:status 307
                    :headers {"location" "https://cf.example/api/"}
                    :body ""}

                   (= (:url req) "https://cf.example/api/")
                   {:status 200 :headers {} :body "ok"}

                   :else
                   {:status 404 :headers {} :body "missing"}))
        wrapped (http-redirects/wrap-redirects-keep-auth client)
        resp (wrapped {:url "https://alias.example/api/"
                       :request-method :get
                       :headers {"authorization" "token secret"
                                 "user-agent" "MadekExporter/test"}})]
    (is (= 200 (:status resp)))
    (is (= "ok" (:body resp)))
    (is (= 2 (count @calls)))
    (is (= :none (:redirect-strategy (first @calls))))
    (is (= "token secret"
           (get-in (second @calls) [:headers "authorization"])))
    (is (= "https://cf.example/api/" (:url (second @calls))))))

(deftest keep-auth-middleware-sits-before-json-coercion
  "307 HTML must not hit wrap-output-coercion before redirects are followed."
  (let [stack (vec (http-redirects/build-middleware))
        keep-idx (.indexOf stack http-redirects/wrap-redirects-keep-auth)
        coerce-idx (.indexOf stack clj-http.client/wrap-output-coercion)]
    (is (pos? keep-idx))
    (is (pos? coerce-idx))
    (is (< keep-idx coerce-idx)
        "keep-auth must be closer to the HTTP client than JSON coercion")))

(deftest wrap-redirects-keep-auth-detects-cloudflare-challenge
  (let [client (fn [_req]
                 {:status 403
                  :headers {"Server" "cloudflare"}
                  :body "<title>Just a moment...</title>"})
        wrapped (http-redirects/wrap-redirects-keep-auth client)]
    (is (thrown-with-msg?
         clojure.lang.ExceptionInfo
         #"blocked.*VPN"
         (wrapped {:url "https://cf.example/api/"
                   :request-method :get
                   :headers {"authorization" "token x"}})))))

(deftest adopt-suggested-url-after-alias-api-redirect
  (let [prev @state/db]
    (try
      (reset! state/db
              {:connection {:url "https://medienarchiv.zhdk.ch"}})
      (let [calls (atom [])
            client (fn [req]
                     (swap! calls conj (:url req))
                     (cond
                       (= (:url req) "https://medienarchiv.zhdk.ch/api")
                       {:status 307
                        :headers {"location" "https://zhdk.medienarchiv.ch/api"}
                        :body "<html>307</html>"}

                       (= (:url req) "https://zhdk.medienarchiv.ch/api")
                       {:status 200
                        :headers {"content-type" "application/json-roa+json"}
                        :body "{\"ok\":true}"}

                       :else
                       {:status 404 :headers {} :body ""}))
            wrapped (http-redirects/wrap-redirects-keep-auth client)
            resp (wrapped {:url "https://medienarchiv.zhdk.ch/api"
                           :request-method :get
                           :headers {"authorization" "token secret"}})]
        (is (= 200 (:status resp)))
        (is (= ["https://medienarchiv.zhdk.ch/api"
                "https://zhdk.medienarchiv.ch/api"]
               @calls))
        (is (= "https://zhdk.medienarchiv.ch"
               (get-in @state/db [:connection :suggested-url])))
        (is (= "https://zhdk.medienarchiv.ch/api"
               (state/connection-entry-point)))
        (is (true? (:madek/redirected resp)))
        (is (= "https://zhdk.medienarchiv.ch/api"
               (:madek/redirect-url resp))))
      (finally
        (reset! state/db prev)))))

(deftest adopt-suggested-url-even-when-cloudflare-blocks
  "Alias 307 → canonical `/api` must set :suggested-url before the CF throw,
  so later download/ROA uses zhdk.medienarchiv.ch directly."
  (let [prev @state/db]
    (try
      (reset! state/db
              {:connection {:url "https://medienarchiv.zhdk.ch"}})
      (let [client (fn [req]
                     (cond
                       (= (:url req) "https://medienarchiv.zhdk.ch/api")
                       {:status 307
                        :headers {"location" "https://zhdk.medienarchiv.ch/api"}
                        :body ""}

                       (= (:url req) "https://zhdk.medienarchiv.ch/api")
                       {:status 403
                        :headers {"Server" "cloudflare"
                                  "cf-mitigated" "challenge"}
                        :body "Attention Required! | Cloudflare"}

                       :else
                       {:status 404 :headers {} :body ""}))
            wrapped (http-redirects/wrap-redirects-keep-auth client)]
        (is (thrown-with-msg?
             clojure.lang.ExceptionInfo
             #"blocked.*VPN"
             (wrapped {:url "https://medienarchiv.zhdk.ch/api"
                       :request-method :get
                       :headers {"authorization" "token secret"}})))
        (is (= "https://zhdk.medienarchiv.ch"
               (get-in @state/db [:connection :suggested-url])))
        (is (= "https://zhdk.medienarchiv.ch/api"
               (state/connection-entry-point))))
      (finally
        (reset! state/db prev)))))

(deftest perf-log-auth-kind
  (is (= "none" (perf-log/auth-kind {})))
  (is (= "token" (perf-log/auth-kind {:headers {"authorization" "token secret"}})))
  (is (= "basic" (perf-log/auth-kind {:headers {"Authorization" "Basic x="}})))
  (is (= "basic" (perf-log/auth-kind {:basic-auth ["u" "p"]})))
  (is (= "other" (perf-log/auth-kind {:headers {"authorization" "Bearer x"}}))))

(deftest perf-log-body-preview-json-and-unread-stream
  (perf-log/clear!)
  (let [raw (.getBytes "{\"secret\":true}" "UTF-8")
        in (java.io.ByteArrayInputStream. raw)
        client (fn [req]
                 (if (string/includes? (str (:url req)) "data-stream")
                   {:status 200 :headers {"content-type" "application/octet-stream"} :body in}
                   {:status 200
                    :headers {"content-type" "application/json"}
                    :body {:id "file-1" :media_entry_id "entry-1"}}))
        wrapped (perf-log/wrap-perf client)]
    (wrapped {:url "https://example.test/api/media-files/file-1" :method :get})
    (wrapped {:url "https://example.test/api/media-files/file-1/data-stream" :method :get})
    (let [[json-entry stream-entry] (perf-log/entries)]
      (is (re-find #"media_entry_id" (:body-preview json-entry)))
      (is (re-find #"entry-1" (:body-preview json-entry)))
      (is (nil? (:body-preview stream-entry)))
      (is (= (alength raw) (.available in))))))

(deftest perf-log-records-authorization-for-curl
  (perf-log/clear!)
  (let [client (fn [req]
                 {:status 200
                  :headers {"content-type" "application/json"}
                  :body "{}"})
        wrapped (perf-log/wrap-perf client)]
    (wrapped {:url "https://example.test/api"
              :method :get
              :headers {"authorization" "token secret-token"
                        "user-agent" "MadekExporter/test"
                        "accept" "application/json-roa+json"}})
    (let [entry (last (perf-log/entries))
          headers (:request-headers entry)]
      (is (= "token" (:auth entry)))
      (is (= "token secret-token" (get headers "authorization")))
      (is (= "MadekExporter/test" (get headers "user-agent")))
      (is (= "application/json-roa+json" (get headers "accept"))))))

(deftest basic-auth-rejects-missing-header
  (let [app (http-server/wrap-http-basic-auth handler "secret")
        resp (app {:headers {}})]
    (is (= 401 (:status resp)))))

(deftest basic-auth-rejects-wrong-password
  (let [app (http-server/wrap-http-basic-auth handler "secret")
        token (.encodeToString (java.util.Base64/getEncoder)
                               (.getBytes "x:wrong" "UTF-8"))
        resp (app {:headers {"authorization" (str "Basic " token)}})]
    (is (= 401 (:status resp)))))

(deftest basic-auth-accepts-password
  (let [app (http-server/wrap-http-basic-auth handler "secret")
        token (.encodeToString (java.util.Base64/getEncoder)
                               (.getBytes "client:secret" "UTF-8"))
        resp (app {:headers {"authorization" (str "Basic " token)}})]
    (is (= 200 (:status resp)))
    (is (= "ok" (:body resp)))))

(deftest safe-export-filename-strips-path-segments
  (is (= "photo.jpg"
         (utils/safe-export-filename "../../etc/passwd/photo.jpg" "id")))
  (is (= "id"
         (utils/safe-export-filename ".." "id")))
  (is (= "id"
         (utils/safe-export-filename "" "id"))))

(deftest validate-target-directory-rejects-relative
  (is (thrown-with-msg? clojure.lang.ExceptionInfo
                        #"absolute"
                        (utils/validate-target-directory "relative/path"))))

(deftest validate-target-directory-rejects-system-prefix
  (is (thrown-with-msg? clojure.lang.ExceptionInfo
                        #"system directory"
                        (utils/validate-target-directory "/usr/local/madek-export")))
  (is (thrown-with-msg? clojure.lang.ExceptionInfo
                        #"system directory"
                        (utils/validate-target-directory "/etc/madek"))))

(deftest client-safe-db-strips-http-options
  (let [db {:connection {:url "https://example.test"
                         :http-options {:basic-auth ["u" "p"]
                                        :headers {"authorization" "token x"}}}
            :download {:target-directory "/tmp"}}
        safe (utils/client-safe-db db)]
    (is (nil? (get-in safe [:connection :http-options])))
    (is (true? (get-in safe [:connection :authenticated?])))
    (is (= "https://example.test" (get-in safe [:connection :url])))))

(deftest safe-uri-to-open
  (is (true? (utils/safe-uri-to-open? "https://example.test/x" "/tmp")))
  (is (false? (utils/safe-uri-to-open? "javascript:alert(1)" "/tmp")))
  (testing "file under target"
    (let [target (System/getProperty "java.io.tmpdir")]
      (is (true? (utils/safe-uri-to-open?
                  (str "file://" target "/export/a.txt") target)))
      (is (false? (utils/safe-uri-to-open? "file:///etc/passwd" target))))))
