(ns madek.exporter.resolve-entity-url-fake-test
  "Speaking-URL resolve against the live fake-madek-api HTML stubs."
  (:require
   [clojure.test :refer [deftest is testing use-fixtures]]
   [madek.exporter.connection :as connection]
   [madek.exporter.export.resolve-entity-url :as resolve-entity-url]
   [madek.exporter.state :as state]))

(def ^:private fake-base-url (System/getenv "FAKE_MADEK_API_TEST_URL"))
(def ^:private valid-token "test-token")
(def ^:private media-entry-id "00000000-0000-4000-8000-000000000010")
(def ^:private set-id "00000000-0000-4000-8000-000000000020")
(def ^:private entry-speaking "fake_export_entry")
(def ^:private set-speaking "fake_export_set")

(defn- require-fake! []
  (when-not fake-base-url
    (throw (ex-info "Set FAKE_MADEK_API_TEST_URL (run ./bin/test-login)" {}))))

(defn clear-state-fixture [f]
  (let [prev @state/db]
    (try
      (reset! state/db {:download {:target-directory
                                   (java.io.File.
                                    (System/getProperty "java.io.tmpdir")
                                    "madek-resolve-test")}})
      (f)
      (finally
        (reset! state/db prev)))))

(use-fixtures :each clear-state-fixture)

(defn- connect-fake! []
  (require-fake!)
  (let [response (connection/connect-to-madek-server
                  {:body {:url fake-base-url
                          :api-token valid-token
                          :sign-in-method :token
                          :api-mode "api"}})]
    (is (= 202 (:status response)) "connect to fake Madek API")))

(deftest resolve-speaking-urls-against-fake-html
  (connect-fake!)
  (testing "UUID entry URL is kept as-is"
    (let [url (str fake-base-url "/entries/" media-entry-id)
          result (resolve-entity-url/resolve-url url)]
      (is (= false (:speaking result)))
      (is (= media-entry-id (:entity-id result)))
      (is (= url (:uuid-url result)))))

  (testing "speaking entry HTML greps MediaEntry uuid"
    (let [url (str fake-base-url "/entries/" entry-speaking)
          result (resolve-entity-url/resolve-url url)]
      (is (= true (:speaking result)))
      (is (= media-entry-id (:entity-id result)))
      (is (= (str fake-base-url "/entries/" media-entry-id)
             (:uuid-url result)))))

  (testing "speaking set HTML greps Collection uuid"
    (let [url (str fake-base-url "/sets/" set-speaking)
          result (resolve-entity-url/resolve-url url)]
      (is (= true (:speaking result)))
      (is (= set-id (:entity-id result)))
      (is (= (str fake-base-url "/sets/" set-id)
             (:uuid-url result)))))

  (testing "307 redirect then HTML still resolves"
    (let [url (str fake-base-url "/entries/_redirect_speaking")
          result (resolve-entity-url/resolve-url url)]
      (is (= true (:speaking result)))
      (is (= media-entry-id (:entity-id result)))))

  (testing "Cloudflare HTML block reports VPN hint"
    (is (thrown-with-msg?
         clojure.lang.ExceptionInfo
         #"blocked.*VPN"
         (resolve-entity-url/resolve-url
          (str fake-base-url "/entries/_cloudflare_challenge"))))))
