(ns madek.exporter.http-auth-test
  (:require
   [clojure.test :refer [deftest is testing]]
   [madek.exporter.perf-log :as perf-log]
   [madek.exporter.server.http-server :as http-server]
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

(deftest perf-log-auth-kind
  (is (= "none" (perf-log/auth-kind {})))
  (is (= "token" (perf-log/auth-kind {:headers {"authorization" "token secret"}})))
  (is (= "basic" (perf-log/auth-kind {:headers {"Authorization" "Basic x="}})))
  (is (= "basic" (perf-log/auth-kind {:basic-auth ["u" "p"]})))
  (is (= "other" (perf-log/auth-kind {:headers {"authorization" "Bearer x"}}))))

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
