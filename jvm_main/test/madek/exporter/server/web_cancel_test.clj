(ns madek.exporter.server.web-cancel-test
  (:require
   [clojure.test :refer [deftest is testing]]
   [madek.exporter.request-log :as request-log]
   [madek.exporter.server.web :as web]
   [madek.exporter.state :as state]
   [madek.exporter.utils :as utils]))

(deftest http-pool-is-replaced-inside-the-lifecycle-lock
  (reset! state/db {:download {:download-generation 1}})
  (let [held? (atom nil)]
    (with-redefs [utils/reset-http-conn-manager!
                  (fn [] (reset! held? (Thread/holdsLock @#'web/download-lifecycle-lock)))]
      (web/cancel-download {}))
    (is (true? @held?))))

(deftest cancel-cannot-land-between-stop-and-reset
  (testing "a concurrent cancel waits for the whole stop+reset transition"
    (reset! state/db {:download {:download-generation 1}})
    (let [cancel-f (atom nil)
          blocked? (atom nil)
          gen (with-redefs [request-log/clear!
                            (fn []
                              (reset! cancel-f (future (web/cancel-download {})))
                              (Thread/sleep 300)
                              (reset! blocked? (not (realized? @cancel-f))))]
                (web/begin-download-run!))]
      (is (true? @blocked?) "cancel must wait for the lifecycle lock")
      (is (= 204 (:status @@cancel-f)))
      (let [download (:download @state/db)]
        (is (= (inc gen) (:download-generation download)))
        (is (true? (:download-cancelled download)))))))

(deftest cancel-marks-its-own-generation
  (reset! state/db {:download {:download-generation 1
                               :download-finished false}})
  (is (= 204 (:status (web/cancel-download {}))))
  (let [download (:download @state/db)]
    (is (= 2 (:download-generation download)))
    (is (true? (:download-finished download)))
    (is (true? (:download-cancelled download)))))
